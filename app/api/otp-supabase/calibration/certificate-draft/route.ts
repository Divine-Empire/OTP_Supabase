import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { requestAccess } from "@/lib/request-access"

// Generate Certificate's snapshot (otp_make_invoice.certificate_draft), saved per wave so it survives a refresh until Process is submitted.
async function authed(request: Request) {
  const access = await requestAccess(request)
  return access.userId ? null : NextResponse.json({ success: false, error: "Not signed in" }, { status: 401 })
}

export async function GET(request: Request) {
  try {
    const denied = await authed(request)
    if (denied) return denied
    const id = new URL(request.url).searchParams.get("makeInvoiceId")
    if (!id) return NextResponse.json({ success: false, error: "Missing makeInvoiceId" }, { status: 400 })
    const { data, error } = await getSupabaseAdmin().from("otp_make_invoice").select("certificate_draft").eq("id", id).maybeSingle()
    if (error) throw error
    return NextResponse.json({ success: true, snapshot: data?.certificate_draft ?? null })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/calibration/certificate-draft exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

export async function PUT(request: Request) {
  try {
    const denied = await authed(request)
    if (denied) return denied
    const { makeInvoiceId, snapshot } = (await request.json()) as { makeInvoiceId?: string; snapshot?: { certs?: unknown[] } }
    if (!makeInvoiceId || !Array.isArray(snapshot?.certs) || snapshot.certs.length === 0) {
      return NextResponse.json({ success: false, error: "Missing makeInvoiceId or snapshot" }, { status: 400 })
    }
    const { error } = await getSupabaseAdmin()
      .from("otp_make_invoice")
      .update({ certificate_draft: snapshot })
      .eq("id", makeInvoiceId)
    if (error) throw error
    return NextResponse.json({ success: true })
  } catch (err: any) {
    console.error("PUT /api/otp-supabase/calibration/certificate-draft exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
