import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { fetchAllRows } from "@/lib/fetch-all"
import { getStageTatMinutes, addTatMinutes } from "@/lib/tat"
import { parseHistoryParams, applyHistoryFilters, pageJson , crmFacet } from "@/lib/history-filters"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"
import {
  getSectionForMode,
  isBiltyRequired,
  FIELD_DEFS,
  FIELD_DB_COLUMN,
  ALL_DYNAMIC_DB_COLUMNS,
  type FieldKey,
} from "@/lib/dispatch-mode"

// Stage — Packaging and Dispatch (otp_* identifiers kept as
// "packaging_transport" — only the UI label changed).
//
// Branches directly off Make Invoice, in PARALLEL with Calibration
// Certificate (not chained after it) — see make-invoice/route.ts, which
// sets packaging_transport_planned unconditionally, for every wave,
// independently of calibration_required. See
// Database/36_packaging_transport_off_make_invoice.sql.
//
// Two-step save (see Database/39_packaging_transport_draft_save.sql):
//   mode "draft" — only Before/After Photo. Creates/updates the SAME
//                  otp_packaging_transport row (keyed by make_invoice_id,
//                  unique) with status='draft'. Still counts as Pending.
//   mode "final" — the rest of the form, branching on the 11-way (+2
//                  legacy) Transport Mode section (see lib/dispatch-mode.ts
//                  and Database/62_dispatch_mode_11way.sql), plus the Bilty
//                  section (Bilty/Docket
//                  files — what the removed Bilty Upload stage used to
//                  collect, Database/65_remove_bilty_upload_stage.sql).
//                  At least one Bilty/Docket file are
//                  mandatory for every non-receiving section, optional for
//                  Customer Pickup / the 2 legacy receiving modes. Always
//                  sets client_confirmation_planned (straight to Client
//                  Confirmation) and flips status to 'submitted'
//                  (creating the row directly if no draft ever existed) —
//                  only now does it count as History.
//
// Pending (Database/106): a live Pre-Invoice wave (invoice made or not) with no
//          otp_packaging_transport row yet = Pending (Packaging); a draft row (docs
//          saved) = Pending (Dispatch). Dispatch Details need the invoice upload.
// History: a matching otp_packaging_transport row exists with
//          status='submitted'.
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const status = searchParams.get("status")
    const supabase = getSupabaseAdmin()

    if (status === "history" && searchParams.has("page")) {
      // Server-paged History (hooks/use-stage-list.ts): one page per request, search /
      // CRM filter / access rules applied in SQL on otp_v_packaging_transport_history.
      const p = parseHistoryParams(searchParams, [], await requestAccess(request))
      const { data, error, count } = await applyHistoryFilters(
        supabase.from("otp_v_packaging_transport_history").select("*", { count: "exact" }),
        p
      )
        .order("created_at", { ascending: false })
        .order("id")
        .range(p.offset, p.to)
      if (error) throw error
      return pageJson(data, count, p, await crmFacet(supabase, "otp_v_packaging_transport_history", p))
    }

    // History is server-paged only (?page=, see lib/history-filters.ts).
    if (status === "history") {
      return NextResponse.json({ success: false, error: "History requires ?page=" }, { status: 400 })
    }

    // Fresh rows come from the anti-join view (Database/72): Make Invoice rows
    // with packaging_transport_planned set and NO packaging row yet (draft or
    // submitted). Drafts stay Pending and are read separately below.
    const freshRows = await fetchAllRows((from, to) =>
      supabase
        .from("otp_v_packaging_transport_fresh_pending")
        .select("*")
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, to)
    )

    const draftRows = await fetchAllRows((from, to) =>
      supabase
        .from("otp_packaging_transport")
        .select("*, order:otp_orders(*), makeInvoice:otp_make_invoice(invoice_number, invoice_date, invoice_upload_url, items, packaging_transport_planned, created_at), queue:otp_pre_invoice_queue(items, invoiced_at)")
        .eq("status", "draft")
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, to)
    )

    return NextResponse.json({ success: true, data: scopeRowsByAccess([...draftRows, ...freshRows], await requestAccess(request)) })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/packaging-transport exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

export async function POST(request: Request) {
  try {
    const { actorName } = await requestAccess(request)
    const body = await request.json()
    const {
      mode,
      queueId,
      beforePhotoUrls,
      afterPhotoUrls,
      transportMode,
      fieldValues,
      receivingCopyUrl,
      biltyUploadUrls,
      transporterRemarks,
      dispatchStatus,
      notOkReason,
    } = body as {
      mode?: "draft" | "final"
      queueId: string // the Pre-Invoice wave
      beforePhotoUrls?: string[]
      afterPhotoUrls?: string[]
      transportMode?: string
      fieldValues?: Partial<Record<FieldKey, string>>
      receivingCopyUrl?: string
      biltyUploadUrls?: string[]
      transporterRemarks?: string
      dispatchStatus?: string
      notOkReason?: string
    }

    if (!queueId) {
      return NextResponse.json({ success: false, error: "Missing queueId" }, { status: 400 })
    }

    const isDraft = mode === "draft"
    // Never trust the client's section choice — re-derive it from the mode
    // string itself (same classification the page used to pick which
    // section to show).
    const section = getSectionForMode(transportMode)
    const sectionDefs = FIELD_DEFS[section] || []

    if (isDraft && (!beforePhotoUrls || beforePhotoUrls.length === 0)) {
      return NextResponse.json({ success: false, error: "At least one Before Photo is required" }, { status: 400 })
    }
    if (!isDraft) {
      if (!transportMode || !transportMode.trim()) {
        return NextResponse.json({ success: false, error: "Transport Mode is required" }, { status: 400 })
      }
      for (const def of sectionDefs) {
        if (!def.required) continue
        const val = def.key === "receiving_copy_url" ? receivingCopyUrl : fieldValues?.[def.key]
        if (!val || !String(val).trim()) {
          return NextResponse.json({ success: false, error: `${def.label} is required` }, { status: 400 })
        }
      }
      if (isBiltyRequired(section)) {
        if (!Array.isArray(biltyUploadUrls) || biltyUploadUrls.length === 0) {
          return NextResponse.json({ success: false, error: "At least one Bilty / Docket file is required" }, { status: 400 })
        }
      }
    }

    const supabase = getSupabaseAdmin()

    const { data: queue, error: queueError } = await supabase
      .from("otp_pre_invoice_queue").select("order_id").eq("id", queueId).eq("status", "invoiced").maybeSingle()
    if (queueError) throw queueError
    if (!queue) return NextResponse.json({ success: false, error: "Pre-Invoice wave not found" }, { status: 404 })

    const { data: makeInvoice, error: miError } = await supabase
      .from("otp_make_invoice").select("id, invoice_upload_url").eq("pre_invoice_queue_id", queueId).maybeSingle()
    if (miError) throw miError

    // Dispatch Details need the invoice; Documentation does not.
    if (!isDraft && !makeInvoice?.invoice_upload_url) {
      return NextResponse.json({ success: false, error: "Dispatch details can be filled only after the invoice is uploaded" }, { status: 400 })
    }

    const { data: existingRow, error: existingError } = await supabase
      .from("otp_packaging_transport")
      .select("id, order_id, status")
      .eq("pre_invoice_queue_id", queueId)
      .maybeSingle()
    if (existingError) throw existingError

    const toNumberOrNull = (val: unknown) => {
      if (val === undefined || val === null || val === "") return null
      const n = Number(val)
      return Number.isFinite(n) ? n : null
    }

    if (isDraft) {
      if (existingRow) {
        // Already has a row (draft or, in theory, re-saving photos on an
        // already-submitted one) — just update the photos in place.
        const { data, error } = await supabase
          .from("otp_packaging_transport")
          .update({
            before_photo_urls: beforePhotoUrls || [],
            after_photo_urls: afterPhotoUrls || [],
          })
          .eq("id", existingRow.id)
          .select()
          .single()
        if (error) throw error
        return NextResponse.json({ success: true, data })
      }

      const { data, error } = await supabase
        .from("otp_packaging_transport")
        .insert({
          pre_invoice_queue_id: queueId,
          make_invoice_id: makeInvoice?.id ?? null,
          order_id: queue.order_id,
          before_photo_urls: beforePhotoUrls || [],
          after_photo_urls: afterPhotoUrls || [],
          status: "draft",
        })
        .select()
        .single()
      if (error) throw error
      return NextResponse.json({ success: true, data })
    }

    // Final submit. Build the dynamic (per-section) columns generically
    // from FIELD_DEFS/FIELD_DB_COLUMN — every dynamic column this section
    // doesn't use is explicitly nulled so a later re-submit under a
    // different mode never leaves stale data from a prior section behind.
    const dynamicFields: Record<string, any> = {}
    for (const col of ALL_DYNAMIC_DB_COLUMNS) dynamicFields[col] = null
    for (const def of sectionDefs) {
      const dbCol = FIELD_DB_COLUMN[def.key]
      if (def.key === "receiving_copy_url") {
        dynamicFields[dbCol] = receivingCopyUrl ? receivingCopyUrl.trim() : null
      } else if (def.key === "expense_amount") {
        dynamicFields[dbCol] = toNumberOrNull(fieldValues?.[def.key])
      } else {
        const val = fieldValues?.[def.key]
        dynamicFields[dbCol] = val && String(val).trim() ? String(val).trim() : null
      }
    }

    // Straight to Client Confirmation for every mode — the old Bilty Upload
    // stage (and its bilty_upload_planned date) no longer exists. The Bilty
    // section's own requirement is enforced above.
    const finalFields = {
      transport_mode: transportMode!.trim(),
      ...dynamicFields,
      bilty_upload_urls: Array.isArray(biltyUploadUrls) ? biltyUploadUrls : [],
      transporter_remarks: transporterRemarks || null,
      dispatch_status: dispatchStatus === "notokay" ? "notokay" : "okay",
      not_ok_reason: dispatchStatus === "notokay" ? notOkReason || null : null,
      created_by: actorName,
      status: "submitted",
      client_confirmation_planned: addTatMinutes(new Date(), await getStageTatMinutes("client_confirmation")),
      ...(beforePhotoUrls ? { before_photo_urls: beforePhotoUrls } : {}),
      ...(afterPhotoUrls ? { after_photo_urls: afterPhotoUrls } : {}),
    }

    if (existingRow) {
      const { data, error } = await supabase
        .from("otp_packaging_transport")
        .update({ ...finalFields, make_invoice_id: makeInvoice!.id })
        .eq("id", existingRow.id)
        .select()
        .single()
      if (error) throw error
      return NextResponse.json({ success: true, data })
    }

    if (!beforePhotoUrls || beforePhotoUrls.length === 0) {
      return NextResponse.json({ success: false, error: "At least one Before Photo is required" }, { status: 400 })
    }

    const { data, error } = await supabase
      .from("otp_packaging_transport")
      .insert({
        pre_invoice_queue_id: queueId,
        make_invoice_id: makeInvoice!.id,
        order_id: queue.order_id,
        ...finalFields,
      })
      .select()
      .single()
    if (error) throw error

    return NextResponse.json({ success: true, data })
  } catch (err: any) {
    console.error("POST /api/otp-supabase/packaging-transport exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
