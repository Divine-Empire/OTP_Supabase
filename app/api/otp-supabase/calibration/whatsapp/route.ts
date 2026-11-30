import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { fetchAllRows } from "@/lib/fetch-all"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"

// Calibration Certificate History -> WhatsApp (all roles, within their own CRM/location access).
// Sends the certificate PDF with the template otp_calibration_certificate_softcopy via the Edge
// Function otp-send-calibration-certificate, which also logs the result on the row
// (whatsapp_sent_status, see Database/93_calibration_whatsapp.sql).

const FUNCTION = "otp-send-calibration-certificate"
const MAX_IDS = 50

const validPhone = (raw: unknown) => {
  let d = String(raw ?? "").replace(/\D/g, "")
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2)
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1)
  return /^[6-9]\d{9}$/.test(d)
}

// The whole History is scanned (not just the visible page): every certificate whose
// whatsapp_sent_status is still blank.
async function pendingRows(request: Request) {
  const access = await requestAccess(request)
  if (!access.userId) return { error: NextResponse.json({ success: false, error: "Not signed in" }, { status: 401 }) }
  const supabase = getSupabaseAdmin()
  const rows = await fetchAllRows((from, to) =>
    supabase
      .from("otp_v_calibration_history")
      .select("id, certificate_upload_url, whatsapp_error, order, crm_name, order_location, makeInvoice")
      .is("whatsapp_sent_status", null)
      .order("created_at", { ascending: false })
      .order("id")
      .range(from, to)
  )
  return { access, rows: scopeRowsByAccess(rows, access) }
}

export async function GET(request: Request) {
  try {
    const r = await pendingRows(request)
    if (r.error) return r.error
    const data = r.rows!.map((row: any) => ({
      id: row.id,
      quotationNo: row.order?.quotation_number || "",
      companyName: row.order?.company_name || "",
      contactNumber: row.order?.phone_number || "",
      invoiceNumber: row.makeInvoice?.invoice_number || "",
      certificateUpload: row.certificate_upload_url || "",
      lastError: row.whatsapp_error || "",
      // Rows that cannot be messaged are listed but not selectable.
      sendable: validPhone(row.order?.phone_number) && !!row.certificate_upload_url,
    }))
    return NextResponse.json({ success: true, data })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/calibration/whatsapp exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

// Sends one batch (the dialog calls this repeatedly, a few rows at a time, so one request
// stays well inside the Edge Function's time limit).
export async function POST(request: Request) {
  try {
    const { ids } = (await request.json()) as { ids?: string[] }
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS || ids.some((i) => typeof i !== "string")) {
      return NextResponse.json({ success: false, error: `ids must be 1-${MAX_IDS} ids` }, { status: 400 })
    }
    const r = await pendingRows(request)
    if (r.error) return r.error
    // Only rows this user may see and that are still unsent.
    const allowed = new Set(r.rows!.map((row: any) => row.id))
    const sendIds = ids.filter((id) => allowed.has(id))
    const notAllowed = ids.length - sendIds.length
    if (sendIds.length === 0) return NextResponse.json({ success: true, sent: 0, failed: notAllowed, skipped: 0, results: [] })

    const base = process.env.SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!base || !key) return NextResponse.json({ success: false, error: "Supabase is not configured" }, { status: 500 })

    const res = await fetch(`${base}/functions/v1/${FUNCTION}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ids: sendIds }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok || !body.success) {
      return NextResponse.json({ success: false, error: body?.error || `WhatsApp service error (HTTP ${res.status})` }, { status: 502 })
    }
    return NextResponse.json({ ...body, failed: (body.failed ?? 0) + notAllowed })
  } catch (err: any) {
    console.error("POST /api/otp-supabase/calibration/whatsapp exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
