import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"

// Calibration Certificate History -> Edit Certificate (all roles, within their own CRM/location
// access). Only Customer Name and Address are editable; they change on every certificate of the
// wave and the wave's PDF is replaced. See Database/91_edit_calibration_certificate.sql.

// Loads the history row (access-scoped) and its saved certificates.
async function loadEditable(id: string, request: Request) {
  const access = await requestAccess(request)
  if (!access.userId) return { error: NextResponse.json({ success: false, error: "Not signed in" }, { status: 401 }) }
  const supabase = getSupabaseAdmin()
  const { data: row, error } = await supabase
    .from("otp_v_calibration_history")
    .select("id, order, crm_name, order_location, makeInvoice, has_snapshot, hardcopy_created_at")
    .eq("id", id)
    .maybeSingle()
  if (error) throw error
  if (!row || scopeRowsByAccess([row], access).length === 0) {
    return { error: NextResponse.json({ success: false, error: "Certificate record not found" }, { status: 404 }) }
  }
  if ((row as any).hardcopy_created_at) {
    return { error: NextResponse.json({ success: false, error: "The Certi. Hardcopy for this order is already generated - the certificate can no longer be edited" }, { status: 409 }) }
  }
  if (!(row as any).has_snapshot) {
    return { error: NextResponse.json({ success: false, error: "This certificate has no saved details, so it cannot be edited" }, { status: 409 }) }
  }
  return { access, supabase, row: row as any }
}

export async function GET(request: Request) {
  try {
    const id = new URL(request.url).searchParams.get("calibrationId")
    if (!id) return NextResponse.json({ success: false, error: "Missing calibrationId" }, { status: 400 })
    const r = await loadEditable(id, request)
    if (r.error) return r.error
    const { data: cc, error } = await r.supabase!.from("otp_calibration_certificate").select("certificate_snapshot").eq("id", id).maybeSingle()
    if (error) throw error
    return NextResponse.json({
      success: true,
      data: { snapshot: cc?.certificate_snapshot, invoiceNumber: r.row.makeInvoice?.invoice_number || "", orderNo: r.row.order?.order_no || "" },
    })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/calibration/edit-certificate exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

export async function PUT(request: Request) {
  try {
    const { calibrationId, customerName, address, pdfUrl } = (await request.json()) as {
      calibrationId?: string
      customerName?: string
      address?: string
      pdfUrl?: string
    }
    if (!calibrationId || !pdfUrl) return NextResponse.json({ success: false, error: "Missing calibrationId or pdfUrl" }, { status: 400 })
    if (!customerName?.trim()) return NextResponse.json({ success: false, error: "Customer Name is required" }, { status: 400 })

    const r = await loadEditable(calibrationId, request)
    if (r.error) return r.error
    const { data, error } = await r.supabase!.rpc("otp_edit_calibration_certificate", {
      p_id: calibrationId,
      p_customer: customerName,
      p_address: address ?? "",
      p_pdf_url: pdfUrl,
      p_actor: r.access!.actorName,
    })
    if (error) {
      // Messages raised by the function are written for the user (409), anything else is a real failure.
      const userFacing = /already generated|no saved details|is required|missing|not found/i.test(error.message)
      return NextResponse.json({ success: false, error: error.message }, { status: userFacing ? 409 : 500 })
    }
    return NextResponse.json({ success: true, data })
  } catch (err: any) {
    console.error("PUT /api/otp-supabase/calibration/edit-certificate exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
