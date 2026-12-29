import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { fetchAllRows } from "@/lib/fetch-all"
import { parseHistoryParams, applyHistoryFilters, pageJson , crmFacet } from "@/lib/history-filters"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"
import { addTatMinutes, getStageTatMinutes } from "@/lib/tat"

// Stage — Calibration Certificate.
//
// Pending: otp_make_invoice.calibration_planned IS NOT NULL (only set when
//          that wave's otp_pre_invoice_queue.calibration_required was true
//          — see make-invoice/route.ts) AND no matching
//          otp_calibration_certificate row yet.
// History: a matching otp_calibration_certificate row exists. A wave with
//          calibration_required = false never gets a planned date, so it
//          never appears here — it just stays done in Make Invoice's own
//          History, as intended.
//
// Packaging and Transport branches directly off Make Invoice in parallel
// with this stage (see make-invoice/route.ts) — not chained after it —
// so this route does not touch packaging_transport_planned.
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const status = searchParams.get("status")
    const supabase = getSupabaseAdmin()

    if (status === "history" && searchParams.has("page")) {
      // Server-paged History (hooks/use-stage-list.ts): one page per request,
      // search / CRM / calibration-type filters and access rules applied in SQL.
      const p = parseHistoryParams(searchParams, ["calibrationType"], await requestAccess(request))
      const query = applyHistoryFilters(
        supabase.from("otp_v_calibration_history").select("*", { count: "exact" }),
        p,
        { extraEq: { calibrationType: "calibration_type" } }
      )
      const { data, error, count } = await query.order("created_at", { ascending: false }).order("id").range(p.offset, p.to)
      if (error) throw error

      // Filter dropdown options must cover the whole History, not just this page.
      const types = await fetchAllRows((from, to) =>
        supabase.from("otp_pre_invoice_queue").select("calibration_type").not("calibration_type", "is", null).order("id").range(from, to)
      )
      const calibrationType = Array.from(new Set(types.map((r: any) => r.calibration_type).filter(Boolean))).sort()
      return pageJson(data, count, p, { facets: { calibrationType, ...(await crmFacet(supabase, "otp_v_calibration_history", p)).facets } })
    }

    // History is server-paged only (?page=, see lib/history-filters.ts).
    if (status === "history") {
      return NextResponse.json({ success: false, error: "History requires ?page=" }, { status: 400 })
    }

    // Anti-join view (Database/72): no done-id list in the URL, paged past
    // PostgREST's 1000-row cap. No fallback to the old NOT IN query -- if the
    // view is missing this should fail loudly, not silently regress.
    const data = await fetchAllRows((from, to) =>
      supabase
        .from("otp_v_calibration_pending")
        .select("*")
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, to)
    )

    return NextResponse.json({ success: true, data: scopeRowsByAccess(data, await requestAccess(request)) })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/calibration exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

export async function POST(request: Request) {
  try {
    const { actorName } = await requestAccess(request)
    const body = await request.json()
    const { makeInvoiceId, certificateNumber, certificateType, certificateUploadUrl, remarks, certificateSnapshot } = body as {
      makeInvoiceId: string
      certificateNumber?: string
      certificateType?: string
      certificateUploadUrl?: string
      remarks?: string
      certificateSnapshot?: { certs?: unknown[] }
    }

    if (!makeInvoiceId) {
      return NextResponse.json({ success: false, error: "Missing makeInvoiceId" }, { status: 400 })
    }

    const supabase = getSupabaseAdmin()

    const { data: makeInvoiceRow, error: miError } = await supabase
      .from("otp_make_invoice")
      .select("order_id, pre_invoice_queue_id")
      .eq("id", makeInvoiceId)
      .maybeSingle()
    if (miError) throw miError
    if (!makeInvoiceRow) {
      return NextResponse.json({ success: false, error: "Make Invoice record not found" }, { status: 404 })
    }

    // Cert. Hardcopy Req. = Yes (captured at Pre-Invoice): this Process also opens the
    // Certi. Hardcopy stage by setting hardcopy_planned (now + that stage's TAT). Waves
    // without the request keep these columns NULL and never reach that stage.
    let hardcopyColumns: Record<string, unknown> = {}
    if (makeInvoiceRow.pre_invoice_queue_id) {
      const { data: queueRow, error: queueError } = await supabase
        .from("otp_pre_invoice_queue")
        .select("cert_hardcopy_required")
        .eq("id", makeInvoiceRow.pre_invoice_queue_id)
        .maybeSingle()
      if (queueError) throw queueError
      if (queueRow?.cert_hardcopy_required === true) {
        if (!Array.isArray(certificateSnapshot?.certs) || certificateSnapshot.certs.length === 0) {
          return NextResponse.json({ success: false, error: "Cert. Hardcopy is required: generate the certificates first" }, { status: 400 })
        }
        hardcopyColumns = {
          hardcopy_planned: addTatMinutes(new Date(), await getStageTatMinutes("certi_hardcopy")),
        }
      }
    }

    const { data, error } = await supabase
      .from("otp_calibration_certificate")
      .insert({
        // Saved for every wave (not only hardcopy ones) so History's Edit Certificate can reopen it.
        certificate_snapshot: Array.isArray(certificateSnapshot?.certs) && certificateSnapshot.certs.length > 0 ? certificateSnapshot : null,
        make_invoice_id: makeInvoiceId,
        order_id: makeInvoiceRow.order_id,
        certificate_number: certificateNumber || null,
        certificate_type: certificateType || null,
        certificate_upload_url: certificateUploadUrl || null,
        remarks: remarks || null,
        created_by: actorName,
        ...hardcopyColumns,
      })
      .select("id, make_invoice_id, order_id, certificate_number, certificate_type, certificate_upload_url, remarks, created_by, created_at, hardcopy_planned")
      .single()

    if (error) throw error
    await supabase.from("otp_make_invoice").update({ certificate_draft: null }).eq("id", makeInvoiceId) // processed: the draft is no longer needed

    return NextResponse.json({ success: true, data })
  } catch (err: any) {
    console.error("POST /api/otp-supabase/calibration exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
