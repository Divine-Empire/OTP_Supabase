import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { parseHistoryParams, applyHistoryFilters, pageJson , crmFacet } from "@/lib/history-filters"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"
import { fetchAllRows } from "@/lib/fetch-all"
import { tryCreatePfmsIndent } from "@/lib/pfms"
import { fetchPackedByOrder, indentCreationFor, nameKey } from "@/lib/packed-qty"
import { createTimer } from "@/lib/server-timing"

// Stage — Indent Creation. Replaces the old "Material Received" stage —
// see Database/52_indent_creation_stage.sql. One table backs all 3 tabs:
//
//   Pending            : indent_created_at IS NULL AND material_received IS NULL
//   Material Received  : indent_created_at IS NOT NULL AND material_received IS NULL
//   History            : material_received IS NOT NULL ('Yes', 'Rejected', 'Cancelled' by Order Cancel, or an old 'No')
//
// An order can get more than one row, one per item name's first-time
// shortage — see packing-list/route.ts. Receiving only some items or qty splits the
// row (Database/118). Reaching History via Yes queues
// the order back into Packing List's own Pending tab for re-checking (see
// material-received/route.ts); 'Rejected' (PATCH below) does not.
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const status = searchParams.get("status") // "pending" | "material-received" | "history"
    const supabase = getSupabaseAdmin()

    if (status === "history" && searchParams.has("page")) {
      // Server-paged History (hooks/use-server-history.ts): one page per request, search /
      // CRM filter / access rules applied in SQL on otp_v_indent_creation_history.
      const p = parseHistoryParams(searchParams, [], await requestAccess(request))
      const { data, error, count } = await applyHistoryFilters(
        supabase.from("otp_v_indent_creation_history").select("*", { count: "exact" }),
        p
      )
        .order("created_at", { ascending: false })
        .order("id")
        .range(p.offset, p.to)
      if (error) throw error
      return pageJson(data, count, p, await crmFacet(supabase, "otp_v_indent_creation_history", p))
    }

    // History is server-paged only (?page=, see lib/history-filters.ts).
    if (status === "history") {
      return NextResponse.json({ success: false, error: "History requires ?page=" }, { status: 400 })
    }

    // material_received IS NULL too on Pending: a 'Rejected' row never gets
    // indent_created_at, so indent_created_at IS NULL alone would keep it here.
    // Access check and the row query are independent -> run together (was: one after the other).
    // Only the order columns the screen uses (items is needed on Pending for the Original / Packed /
    // Remaining table), not the whole otp_orders row.
    const timer = createTimer()
    const orderCols =
      "id, created_at, order_no, quotation_number, company_name, crm_name, order_location, items_accessories, contact_person, phone_number, quotation_copy" +
      (status === "material-received" ? "" : ", items")
    const [access, data] = await Promise.all([
      timer.time("access", requestAccess(request)),
      timer.time(
        "rows",
        fetchAllRows((from, to) => {
          const q = supabase.from("otp_indent_creation").select(`*, order:otp_orders(${orderCols})`)
          const filtered =
            status === "material-received"
              ? q.not("indent_created_at", "is", null).is("material_received", null)
              : q.is("indent_created_at", null).is("material_received", null)
          return filtered.order("created_at", { ascending: false }).order("id").range(from, to)
        })
      ),
    ])

    const scoped = scopeRowsByAccess(data, access)
    // Pending: same Original / Packed numbers Packing List shows (lib/packed-qty.ts).
    if (status !== "material-received" && scoped.length > 0) {
      const packedByOrder = await timer.time("packed", fetchPackedByOrder(supabase, scoped.map((r: any) => r.order_id)))
      for (const r of scoped as any[]) r.packedByName = packedByOrder.get(r.order_id) || {}
    }

    return NextResponse.json({ success: true, data: scoped }, { headers: timer.headers() })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/indent-creation exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

// Submits the Indent Creation process form (Pending -> Material Received tab).
export async function POST(request: Request) {
  try {
    const { actorName } = await requestAccess(request)
    const body = await request.json()
    const {
      indentId,
      items: editedItems,
      warehouseLocation,
      receivingLeadTime,
      inventoryPhotoUrl,
      remarks,
      retry,
    } = body as {
      // retry: re-send to PFMS a row that is already in Material Receiving but PFMS never accepted.
      retry?: boolean
      indentId: string
      // The qty the user left on each item in the form (matched by item_name). 0 = not needed.
      items?: { item_name: string; qty: number | string }[]
      warehouseLocation?: string
      receivingLeadTime?: number | string
      inventoryPhotoUrl?: string
      remarks?: string
    }

    if (!indentId) {
      return NextResponse.json({ success: false, error: "Missing indentId" }, { status: 400 })
    }

    if (!warehouseLocation || !(Number(receivingLeadTime) > 0)) {
      return NextResponse.json({ success: false, error: "Warehouse location and Lead Time are required" }, { status: 400 })
    }

    const supabase = getSupabaseAdmin()

    const { data: indentRow, error: fetchError } = await supabase
      .from("otp_indent_creation")
      .select("order_id, items, indent_created_at, material_received, pfms_indent_nos, order:otp_orders(order_no, crm_name, items)")
      .eq("id", indentId)
      .maybeSingle()
    if (fetchError) throw fetchError
    if (!indentRow) {
      return NextResponse.json({ success: false, error: "Indent record not found" }, { status: 404 })
    }
    // A retry is only allowed while PFMS has no numbers for this row, so it can never raise a duplicate.
    const retryable = retry && indentRow.indent_created_at && !indentRow.material_received && !indentRow.pfms_indent_nos?.length
    if (!retryable && (indentRow.indent_created_at || indentRow.material_received)) {
      return NextResponse.json({ success: false, error: retry ? "Purchase already has this indent" : "Indent already processed" }, { status: 409 })
    }

    // Items whose qty dropped to 0 (quotation reduced/removed after the
    // shortage was raised) are dropped here rather than indented, and saved
    // back so Material Received later only opens ledger rows for real qty.
    // The qty typed in the form is applied first (item_name match), so the form's edits and the
    // submit are one atomic step; then 0-qty items drop out.
    let currentItems = (indentRow.items || []) as any[]
    if (Array.isArray(editedItems)) {
      const qtyByName = new Map(editedItems.map((it) => [nameKey(it.item_name), Number(it.qty)]))
      for (const q of qtyByName.values()) {
        if (!Number.isFinite(q) || q < 0) {
          return NextResponse.json({ success: false, error: "Qty must be 0 or more" }, { status: 400 })
        }
      }
      currentItems = currentItems.map((it) => {
        const k = nameKey(it.item_name)
        return qtyByName.has(k) ? { ...it, qty: qtyByName.get(k) } : it
      })
    }
    const liveItems = currentItems.filter((it) => (Number(it.qty) || 0) > 0)
    if (liveItems.length === 0) {
      return NextResponse.json(
        { success: false, error: "All items are 0 qty — reject this indent instead" },
        { status: 400 }
      )
    }
    // Decided here from the real order list, never taken from the browser.
    const creationFor = indentCreationFor((indentRow as any).order?.items, liveItems)

    // Two steps so the form never waits on PFMS: the first submit only saves here (row moves to
    // Material Receiving), then the page re-posts with retry: true in the background, which is the
    // only path that calls PFMS. A PFMS failure is recorded (pfms_error) and shown with a Retry.
    const pfms = !retryable ? null : await tryCreatePfmsIndent({
      orderNo: (indentRow as any).order?.order_no || "",
      // pfms_indent_generation.createdBy = the order's CRM; .attachment = the Inventory Photo url.
      createdBy: (indentRow as any).order?.crm_name || null,
      attachmentUrl: inventoryPhotoUrl || null,
      warehouseLocation: warehouseLocation || null,
      leadTime: receivingLeadTime ? Number(receivingLeadTime) : null,
      items: liveItems.map((it: any) => ({ item_code: it.item_code, item_name: it.item_name, qty: it.qty })),
    })

    const { error: updateError } = await supabase
      .from("otp_indent_creation")
      .update({
        indent_creation_for: creationFor,
        created_by: actorName,
        warehouse_location: warehouseLocation || null,
        receiving_lead_time: receivingLeadTime ? Number(receivingLeadTime) : null,
        inventory_photo_url: inventoryPhotoUrl || null,
        remarks: remarks || null,
        // A retry keeps the original submit time.
        ...(retryable ? {} : { indent_created_at: new Date().toISOString() }),
        // PFMS makes one indent per item (IN-123A, IN-123B...): keep all of them.
        ...(pfms ? { pfms_indent_nos: pfms.ids, pfms_error: pfms.ids ? null : pfms.error || "Purchase request failed" } : {}),
        items: liveItems,
      })
      .eq("id", indentId)
    if (updateError) throw updateError

    if (!pfms) return NextResponse.json({ success: true, pfmsStatus: "pending" })
    return NextResponse.json({
      success: true,
      pfmsStatus: pfms.ids ? "created" : process.env.PFMS_CREATE_INDENT_URL ? "failed" : "not_configured",
      pfmsIndentNos: pfms.ids || [],
      pfmsError: pfms.ids ? null : pfms.error,
    })
  } catch (err: any) {
    console.error("POST /api/otp-supabase/indent-creation exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

// Pending-tab only (indent_created_at IS NULL) actions on a row:
//   editQty — set each item's qty (>= 0), matched by item_name. (The form now sends its qty edits
//             with Submit / Reject instead; this stays for direct API use.)
//   reject  — only when every item is 0 qty (optionally sent along as `items`): straight to History as
//             'Rejected'. No PFMS indent, and deliberately no
//             otp_check_inventory_shortage ledger row (unlike Material
//             Received), so the order is NOT queued back into Packing List.
export async function PATCH(request: Request) {
  try {
    const body = await request.json()
    const { indentId, action, items, by } = body as {
      indentId: string
      action: "editQty" | "reject"
      items?: { item_name: string; qty: number }[]
      by?: string
    }

    if (!indentId || (action !== "editQty" && action !== "reject")) {
      return NextResponse.json({ success: false, error: "Missing indentId or invalid action" }, { status: 400 })
    }

    const supabase = getSupabaseAdmin()
    const { data: row, error: fetchError } = await supabase
      .from("otp_indent_creation")
      .select("items, indent_created_at, material_received")
      .eq("id", indentId)
      .maybeSingle()
    if (fetchError) throw fetchError
    if (!row) return NextResponse.json({ success: false, error: "Indent record not found" }, { status: 404 })
    if (row.indent_created_at || row.material_received) {
      return NextResponse.json({ success: false, error: "Only Pending indents can be edited or rejected" }, { status: 409 })
    }

    const current = (row.items || []) as any[]

    if (action === "editQty") {
      if (!Array.isArray(items)) {
        return NextResponse.json({ success: false, error: "Missing items" }, { status: 400 })
      }
      const qtyByName = new Map(items.map((it) => [(it.item_name || "").trim().toLowerCase(), Number(it.qty)]))
      for (const q of qtyByName.values()) {
        if (!Number.isFinite(q) || q < 0) {
          return NextResponse.json({ success: false, error: "Qty must be 0 or more" }, { status: 400 })
        }
      }
      const updated = current.map((it) => {
        const key = (it.item_name || "").trim().toLowerCase()
        return qtyByName.has(key) ? { ...it, qty: qtyByName.get(key) } : it
      })
      const { error } = await supabase.from("otp_indent_creation").update({ items: updated }).eq("id", indentId)
      if (error) throw error
      return NextResponse.json({ success: true })
    }

    // The form sends the qty it shows (all 0 when the user zeroed every item) along with the reject.
    let effective = current
    if (Array.isArray(items)) {
      const qtyByName = new Map(items.map((it) => [nameKey(it.item_name), Number(it.qty)]))
      effective = current.map((it) => {
        const k = nameKey(it.item_name)
        return qtyByName.has(k) ? { ...it, qty: qtyByName.get(k) } : it
      })
    }
    if (effective.some((it) => (Number(it.qty) || 0) > 0)) {
      return NextResponse.json(
        { success: false, error: "Only an indent whose items are all 0 qty can be rejected" },
        { status: 400 }
      )
    }
    const { error } = await supabase
      .from("otp_indent_creation")
      .update({
        items: effective,
        material_received: "Rejected",
        material_received_by: by || null,
        material_received_at: new Date().toISOString(),
      })
      .eq("id", indentId)
      .is("indent_created_at", null)
      .is("material_received", null)
    if (error) throw error
    return NextResponse.json({ success: true })
  } catch (err: any) {
    console.error("PATCH /api/otp-supabase/indent-creation exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
