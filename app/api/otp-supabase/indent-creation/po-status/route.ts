import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"

// Item List dialog (Indent Creation): the POs PFMS linked to this indent's items at PO Entry
// (otp_indent_po_allocation, Database/104), each with its live PFMS stage. Status comes from
// PFMS /api/integrations/otp-status (same base URL as create-indent, key PFMS_LINK_KEY); if
// PFMS can't be reached the PO links still show, with statusError set.
export async function GET(request: Request) {
  try {
    const indentId = new URL(request.url).searchParams.get("indentId")
    if (!indentId) return NextResponse.json({ success: false, error: "Missing indentId" }, { status: 400 })

    const { data: allocations, error } = await getSupabaseAdmin()
      .from("otp_indent_po_allocation")
      .select("item_name, qty, po_number, pfms_indent_no, created_at")
      .eq("indent_creation_id", indentId)
      .order("created_at")
    if (error) throw error
    if (!allocations?.length) return NextResponse.json({ success: true, data: [] })

    const baseUrl = process.env.PFMS_CREATE_INDENT_URL
    const key = process.env.PFMS_LINK_KEY
    let status: Record<string, any> = {}
    let statusError: string | null = null
    if (!baseUrl || !key) {
      statusError = "Purchase status link is not configured (PFMS_CREATE_INDENT_URL / PFMS_LINK_KEY)"
    } else {
      try {
        const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/integrations/otp-status`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-api-key": key },
          body: JSON.stringify({ indentNos: allocations.map((a) => a.pfms_indent_no) }),
          signal: AbortSignal.timeout(15000),
          cache: "no-store",
        })
        const json = await res.json().catch(() => ({}))
        if (json.success) status = json.data || {}
        else statusError = json.error || `Purchase returned HTTP ${res.status}`
      } catch (err: any) {
        statusError = err?.name === "TimeoutError" ? "Purchase did not respond in time" : err?.message || "Purchase unreachable"
      }
    }

    return NextResponse.json({
      success: true,
      data: allocations.map((a) => ({ ...a, status: status[a.pfms_indent_no] || null })),
      statusError,
    })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/indent-creation/po-status exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
