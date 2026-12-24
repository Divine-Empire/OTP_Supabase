import { NextResponse } from "next/server"
import { consumeWaveReservation } from "@/lib/ims-reservation"
import { getSupabaseAdmin } from "@/lib/supabase"
import { parseHistoryParams, applyHistoryFilters, pageJson , crmFacet } from "@/lib/history-filters"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"
import { getStageTatMinutes, addTatMinutes } from "@/lib/tat"

import { nameKey, orderHeadroom } from "@/lib/packed-qty"

// Sums {item_name, qty} rows by nameKey() — used to diff "what was queued"
// against "what's being submitted now" so a qty reduction (see POST) can be
// detected per item name, not per exploded row.
function sumQtyByName(rows: { item_name?: string; qty?: number }[]): Map<string, number> {
  const totals = new Map<string, number>()
  for (const r of rows || []) {
    const key = nameKey(r.item_name)
    if (!key) continue
    totals.set(key, (totals.get(key) || 0) + (Number(r.qty) || 0))
  }
  return totals
}

// Stage — Pre-Invoice.
//
// Pending: otp_pre_invoice_queue.status = 'pending' (a queue row per wave —
//          Check Inventory's available-qty submission creates one; a future
//          Material Received partial-receipt submission will create more
//          for the same order).
// History: otp_pre_invoice_queue.status = 'invoiced', set on Submit here —
//          this stage doesn't capture the Invoice Number itself; that's
//          Make Invoice's job, one stage later, on its own otp_make_invoice
//          table (see Database/25_otp_make_invoice.sql). status is the sole
//          pending/history signal here, same as every other stage.
//
// The Process dialog's "Delivery Note (Inv.) Required" choice decides which
// of the two downstream planned dates gets set here (see
// Database/37_pre_invoice_debit_note_choice.sql):
//   YES -> debit_note_planned set, make_invoice_planned left null — wave
//          goes to Delivery Note (Inv.)'s Pending first; make_invoice_planned
//          only gets set once THAT stage is processed (unchanged, see
//          delivery-note-for-invoice/route.ts).
//   NO  -> make_invoice_planned set directly, debit_note_planned left
//          null — wave skips Delivery Note (Inv.) and goes straight to Make
//          Invoice's Pending.
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const isHistory = searchParams.get("status") === "history"
    const status = isHistory ? "invoiced" : "pending"
    const supabase = getSupabaseAdmin()
    if (isHistory && searchParams.has("page")) {
      // Server-paged History (hooks/use-stage-list.ts): one page per request, search /
      // CRM filter / access rules applied in SQL on otp_v_pre_invoice_history.
      const p = parseHistoryParams(searchParams, [], await requestAccess(request))
      const { data, error, count } = await applyHistoryFilters(
        supabase.from("otp_v_pre_invoice_history").select("*", { count: "exact" }),
        p
      )
        .order("created_at", { ascending: false })
        .order("id")
        .range(p.offset, p.to)
      if (error) throw error
      return pageJson(data, count, p, await crmFacet(supabase, "otp_v_pre_invoice_history", p))
    }

    // History is server-paged only (?page=, handled above).
    if (isHistory) {
      return NextResponse.json({ success: false, error: "History requires ?page=" }, { status: 400 })
    }

    let q1 = supabase
      .from("otp_pre_invoice_queue")
      .select(
        "*, order:otp_orders(*, shortages:otp_check_inventory_shortage(shortage_qty, status), indents:otp_indent_creation(items, material_received)), released:otp_released_stock(item_name, qty_released, reason, released_by, created_at)"
      )
      .eq("status", status)
      .order("created_at", { ascending: false })
    let { data, error } = await q1

    // Database/55_otp_released_stock.sql not applied yet — PostgREST can't
    // resolve the embedded `released` relation and fails the WHOLE query.
    // Degrade to the same select without it rather than breaking this
    // entire stage's Pending/History while that migration is pending.
    if (error && (error.code === "PGRST205" || /schema cache|could not find/i.test(error.message || ""))) {
      console.warn("otp_released_stock table not found yet — fetching pre-invoice without it:", error.message)
      let q2 = supabase
        .from("otp_pre_invoice_queue")
        .select("*, order:otp_orders(*, shortages:otp_check_inventory_shortage(shortage_qty, status), indents:otp_indent_creation(items, material_received))")
        .eq("status", status)
        .order("created_at", { ascending: false })
      ;({ data, error } = await q2)
    }

    if (error) throw error

    return NextResponse.json({ success: true, data: scopeRowsByAccess(data || [], await requestAccess(request)) })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/pre-invoice exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

export async function POST(request: Request) {
  try {
    const { actorName } = await requestAccess(request)
    const body = await request.json()
    const {
      id,
      items,
      calibrationRequired,
      calibrationType,
      certHardcopyRequired,
      hardcopyDeliveryType,
      hardcopyDeliveryAddress,
      transportId,
      gstNumber,
      vehicleNumber,
      dispatchLocation,
      directDispatchDetails,
      paymentAttachmentUrl,
      srnAttachmentUrl,
      remarks,
      paymentMode,
      DeliveryNoteForInvoiceRequired,
    } = body as {
      id: string
      items?: { item_code: string; item_name: string; qty: number; serial_no?: string }[]
      calibrationRequired?: "YES" | "NO" | ""
      calibrationType?: string
      certHardcopyRequired?: "YES" | "NO" | ""
      hardcopyDeliveryType?: "Billing Address" | "Shipping Address" | "Other" | ""
      hardcopyDeliveryAddress?: string
      transportId?: string
      gstNumber?: string
      vehicleNumber?: string
      dispatchLocation?: string
      directDispatchDetails?: string
      paymentAttachmentUrl?: string
      srnAttachmentUrl?: string
      remarks?: string
      paymentMode?: string
      DeliveryNoteForInvoiceRequired?: "YES" | "NO" | ""
      mergeIds?: string[] // other pending waves of the same order, billed together with `id` (see otp_merge_queue_waves)
    }
    const mergeIds = (body.mergeIds || []).filter((m: string) => m && m !== id)

    if (!id) {
      return NextResponse.json({ success: false, error: "Missing id" }, { status: 400 })
    }

    // Checked up front: the merge and stock release below can't be undone.
    if (!paymentMode || !dispatchLocation || !calibrationRequired || !DeliveryNoteForInvoiceRequired || (calibrationRequired === "YES" && !calibrationType)) {
      return NextResponse.json(
        { success: false, error: "Payment Mode, Dispatch Location, Calib. Certificate Req., Calibration Type (when required) and Delivery Note (Inv.) Required are mandatory" },
        { status: 400 }
      )
    }
    const hardcopyWanted = calibrationRequired === "YES" && certHardcopyRequired === "YES"
    if (hardcopyWanted && !hardcopyDeliveryType) {
      return NextResponse.json({ success: false, error: "Hardcopy Delivery Add. is required when Cert. Hardcopy Req. is Yes" }, { status: 400 })
    }
    // Only "Other" carries a typed address from the form; Billing / Shipping are read from the order below.
    if (hardcopyWanted && hardcopyDeliveryType === "Other" && !hardcopyDeliveryAddress?.trim()) {
      return NextResponse.json({ success: false, error: "Please enter the hardcopy delivery address" }, { status: 400 })
    }

    const supabase = getSupabaseAdmin()

    // Validate everything before merging — the merge itself can't be undone.
    const { data: waveRows, error: waveError } = await supabase
      .from("otp_pre_invoice_queue")
      .select("id, items, order_id, status, edit_request")
      .in("id", [id, ...mergeIds])
    if (waveError) throw waveError
    const primaryRow = (waveRows || []).find((r: any) => r.id === id)
    if (!primaryRow || primaryRow.status !== "pending") {
      return NextResponse.json({ success: false, error: "Queue row not found or already invoiced" }, { status: 404 })
    }
    if (
      (waveRows || []).length !== mergeIds.length + 1 ||
      (waveRows || []).some((r: any) => r.status !== "pending" || r.order_id !== primaryRow.order_id)
    ) {
      return NextResponse.json(
        { success: false, error: "Selected waves must all be pending and belong to the same order" },
        { status: 400 }
      )
    }

    // A CRM edit request is waiting for Packing List to apply it; qty can't be cut here (only via Request Edit).
    if ((waveRows || []).some((r: any) => r.edit_request)) {
      return NextResponse.json({ success: false, error: "This wave is waiting for the Packing List update (CRM edit request) and can't be processed yet" }, { status: 409 })
    }
    if (items) {
      const sent = sumQtyByName(items)
      for (const [key, queued] of sumQtyByName((waveRows || []).flatMap((r: any) => r.items || []))) {
        if ((sent.get(key) || 0) < queued) {
          return NextResponse.json({ success: false, error: `${key}: qty can't be reduced while processing — use Request Edit` }, { status: 400 })
        }
      }
    }

    // Billing / Shipping Address are snapshotted from the order here (not trusted from the browser), so a
    // later edit of the order's address cannot change where this hardcopy goes.
    let hardcopyAddress = hardcopyDeliveryAddress?.trim() || ""
    if (hardcopyWanted && hardcopyDeliveryType !== "Other") {
      const { data: orderAddr, error: orderAddrError } = await supabase
        .from("otp_orders")
        .select("billing_address, shipping_address")
        .eq("id", primaryRow.order_id)
        .maybeSingle()
      if (orderAddrError) throw orderAddrError
      hardcopyAddress = ((hardcopyDeliveryType === "Billing Address" ? orderAddr?.billing_address : orderAddr?.shipping_address) || "").trim()
      if (!hardcopyAddress) {
        return NextResponse.json(
          { success: false, error: `This order has no ${hardcopyDeliveryType} saved. Choose "Other" and type the delivery address.` },
          { status: 400 }
        )
      }
    }

    if (mergeIds.length > 0) {
      const { error: mergeError } = await supabase.rpc("otp_merge_queue_waves", {
        p_primary: id,
        p_others: mergeIds,
        p_stage: "pre_invoice",
      })
      if (mergeError) throw mergeError
    }

    // Delivery Note (Inv.) is now a user choice made right here in the Process
    // dialog — YES routes the wave through Delivery Note (Inv.) first (its
    // planned date set now, same timing as invoiced_at, unchanged from
    // before); NO skips it and unlocks Make Invoice directly instead.
    // Planned = this record's creation time (now) + that stage's TAT.
    const DeliveryNoteRequired = DeliveryNoteForInvoiceRequired === "YES"
    const DeliveryNotePlanned = DeliveryNoteRequired
      ? addTatMinutes(new Date(), await getStageTatMinutes("debit_note_for_invoice"))
      : null
    const makeInvoicePlanned = DeliveryNoteRequired
      ? null
      : addTatMinutes(new Date(), await getStageTatMinutes("make_invoice"))

    const { data, error } = await supabase
      .from("otp_pre_invoice_queue")
      .update({
        created_by: actorName,
        status: "invoiced",
        invoiced_at: new Date().toISOString(),
        debit_note_for_invoice_required: DeliveryNoteRequired,
        debit_note_planned: DeliveryNotePlanned,
        make_invoice_planned: makeInvoicePlanned,
        // Items get saved back finalized (per-serial rows the warehouse
        // person confirmed/adjusted in the Pre-Invoice dialog), replacing
        // the lump-qty breakdown Check Inventory originally queued.
        ...(items ? { items } : {}),
        calibration_required: calibrationRequired === "YES" ? true : calibrationRequired === "NO" ? false : null,
        calibration_type: calibrationType || null,
        // Hardcopy only applies to a calibrated wave; anything else stores NULLs
        // (a wave processed before this feature also has NULL = never hardcopy).
        cert_hardcopy_required:
          calibrationRequired === "YES" ? (certHardcopyRequired === "YES" ? true : certHardcopyRequired === "NO" ? false : null) : null,
        hardcopy_delivery_type: hardcopyWanted ? hardcopyDeliveryType || null : null,
        hardcopy_delivery_address: hardcopyWanted ? hardcopyAddress || null : null,
        transport_id: transportId || null,
        gst_number: gstNumber || null,
        vehicle_number: vehicleNumber || null,
        dispatch_location: dispatchLocation || null,
        direct_dispatch_details: directDispatchDetails || null,
        payment_attachment_url: paymentAttachmentUrl || null,
        srn_attachment_url: srnAttachmentUrl || null,
        remarks: remarks || null,
        payment_mode: paymentMode || null,
      })
      .eq("id", id)
      .eq("status", "pending")
      .select()
      .single()

    if (error) throw error
    if (!data) {
      return NextResponse.json(
        { success: false, error: "Queue row not found or already invoiced" },
        { status: 404 }
      )
    }

    // Processed: the stock this wave had reserved at its location now really
    // leaves it (OUT in IMS). What the dialog finally saved is what goes out.
    await consumeWaveReservation(supabase, { primaryId: id, mergedIds: mergeIds, finalItems: items })

    return NextResponse.json({ success: true, data })
  } catch (err: any) {
    console.error("POST /api/otp-supabase/pre-invoice exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

// CRM "Request Edit" on a still-pending wave: asks Packing List to change this wave's qty (cut or raise). It only
// records the request, locks the wave (Process / a second request are refused) and notifies Packing List; the qty
// itself changes when the warehouse applies it in Packing List History (packing-list PATCH), which unlocks the wave.
// action "withdraw" cancels a request nobody has applied yet.
export async function PATCH(request: Request) {
  try {
    const { actorName } = await requestAccess(request)
    const { id, action, items } = (await request.json()) as {
      id: string
      action?: "request" | "withdraw"
      items?: { item_name: string; qty: number; reason?: string }[]
    }
    if (!id || (action !== "request" && action !== "withdraw")) {
      return NextResponse.json({ success: false, error: "Missing id or invalid action" }, { status: 400 })
    }

    const supabase = getSupabaseAdmin()
    const { data: row, error: rowError } = await supabase
      .from("otp_pre_invoice_queue")
      .select("items, order_id, source_id, edit_request, order:otp_orders(order_no, crm_name)")
      .eq("id", id)
      .eq("status", "pending")
      .maybeSingle()
    if (rowError) throw rowError
    if (!row) return NextResponse.json({ success: false, error: "Queue row not found or already processed" }, { status: 404 })

    const order = row.order as any
    const label = `${order?.order_no || "Order"}${order?.crm_name ? ` (${order.crm_name})` : ""}`
    const notify = (kind: string, message: string, changes: any[] = []) =>
      supabase.from("otp_notifications").insert({
        stage: "packing-list",
        kind,
        order_id: row.order_id,
        order_no: order?.order_no || null,
        crm_name: order?.crm_name || null,
        queue_id: id,
        inventory_id: row.source_id,
        message,
        changes,
        created_by: actorName,
      })

    if (action === "withdraw") {
      if (!row.edit_request) return NextResponse.json({ success: true, changed: false })
      const { error } = await supabase.from("otp_pre_invoice_queue").update({ edit_request: null }).eq("id", id).eq("status", "pending")
      if (error) throw error
      const { error: notifyError } = await notify("withdrawn", `${label} — CRM withdrew the Packing List edit request`)
      if (notifyError) throw notifyError
      return NextResponse.json({ success: true, changed: true })
    }

    if (row.edit_request) {
      return NextResponse.json({ success: false, error: "An edit request is already waiting for Packing List" }, { status: 409 })
    }

    // A raise can't go past this wave's ordered qty...
    const queued = sumQtyByName(row.items || [])
    const { data: inv, error: invError } = await supabase.from("otp_check_inventory").select("items").eq("id", row.source_id).maybeSingle()
    if (invError) throw invError
    // ...plus whatever an earlier cut on this order freed and nobody has taken yet (so a cut can be reverted).
    const { data: freed, error: freedError } = await supabase
      .from("otp_released_stock").select("item_name, qty_remaining").eq("from_edit_request", true).eq("source_order_id", row.order_id).gt("qty_remaining", 0)
    if (freedError) throw freedError
    const orderedByName = new Map<string, number>(((inv?.items || []) as any[]).map((it) => [nameKey(it.item_name), Number(it.ordered_qty) || 0]))
    for (const f of freed || []) orderedByName.set(nameKey(f.item_name), (orderedByName.get(nameKey(f.item_name)) || 0) + Number(f.qty_remaining))
    // Never past the order's total qty across all waves (otp_orders.items).
    const headroom = await orderHeadroom(supabase, row.order_id)
    for (const it of (inv?.items || []) as any[]) {
      const k = nameKey(it.item_name)
      orderedByName.set(k, Math.min(orderedByName.get(k) ?? 0, (Number(it.scanned_qty) || 0) + (headroom[k] ?? 0)))
    }

    const changed: { item_name: string; from_qty: number; to_qty: number; reason: string }[] = []
    for (const it of items || []) {
      const key = nameKey(it.item_name)
      const from = queued.get(key)
      const to = Number(it.qty)
      if (from === undefined) return NextResponse.json({ success: false, error: `${it.item_name}: not in this wave` }, { status: 400 })
      if (!Number.isInteger(to) || to < 0) {
        return NextResponse.json({ success: false, error: `${it.item_name}: qty must be a whole number, 0 or more` }, { status: 400 })
      }
      if (to === from) continue
      if (to > (orderedByName.get(key) ?? from)) {
        return NextResponse.json({ success: false, error: `${it.item_name}: can't exceed the ordered qty (${orderedByName.get(key) ?? from})` }, { status: 400 })
      }
      if (!it.reason?.trim()) return NextResponse.json({ success: false, error: `${it.item_name}: a reason is required` }, { status: 400 })
      changed.push({ item_name: it.item_name, from_qty: from, to_qty: to, reason: it.reason.trim() })
    }
    if (changed.length === 0) return NextResponse.json({ success: false, error: "No qty was changed" }, { status: 400 })

    const { error } = await supabase
      .from("otp_pre_invoice_queue")
      .update({ edit_request: { items: changed, requested_by: actorName, requested_at: new Date().toISOString() } })
      .eq("id", id)
      .eq("status", "pending")
      .is("edit_request", null)
    if (error) throw error
    const { error: notifyError } = await notify(
      "edit_request",
      `${label} — CRM requested a Packing List edit`,
      changed.map((c) => ({ item_name: c.item_name, scanned_before: c.from_qty, scanned_after: c.to_qty, reason: c.reason }))
    )
    if (notifyError) throw notifyError

    return NextResponse.json({ success: true, changed: true })
  } catch (err: any) {
    console.error("PATCH /api/otp-supabase/pre-invoice exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
