import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"
import { fetchAllRows } from "@/lib/fetch-all"
import { nameKey } from "@/lib/packed-qty"

const isDead = (s: any) => /Cancelled|Rejected/.test(s?.stage || "")

// The POs of an indent's items (?indentId=), or of every indent in Material Receiving (no id: the export),
// each with its live PFMS stage. A PO comes from the link made at PFMS PO Entry (otp_indent_po_allocation,
// Database/104); an item with no link falls back to the PO on its own Purchase indent, if that got one.
// Status comes from PFMS /api/integrations/otp-status (same base URL as create-indent, key PFMS_LINK_KEY);
// if PFMS can't be reached the linked POs still show, with statusError set.
export async function GET(request: Request) {
  try {
    const indentId = new URL(request.url).searchParams.get("indentId")
    const supabase = getSupabaseAdmin()
    const [access, rows] = await Promise.all([
      requestAccess(request),
      fetchAllRows((from, to) => {
        const q = supabase
          .from("otp_indent_creation")
          .select("id, items, pfms_indent_nos, order:otp_orders(crm_name, order_location), links:otp_indent_po_allocation(item_name, qty, po_number, pfms_indent_no, created_at)")
        return (indentId ? q.eq("id", indentId) : q.not("indent_created_at", "is", null).is("material_received", null)).order("id").range(from, to)
      }),
    ])
    const indents = scopeRowsByAccess(rows as any[], access)

    const baseUrl = process.env.PFMS_CREATE_INDENT_URL
    const key = process.env.PFMS_LINK_KEY
    const nos = Array.from(new Set(indents.flatMap((r) => [...r.links.map((l: any) => l.pfms_indent_no), ...(r.pfms_indent_nos || [])])))
    const status: Record<string, any> = {}
    let statusError: string | null = null
    if (!baseUrl || !key) {
      statusError = "Purchase status link is not configured (PFMS_CREATE_INDENT_URL / PFMS_LINK_KEY)"
    } else {
      try {
        // PFMS answers at most 500 numbers per call.
        for (let i = 0; i < nos.length; i += 500) {
          const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/integrations/otp-status`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-api-key": key },
            body: JSON.stringify({ indentNos: nos.slice(i, i + 500) }),
            signal: AbortSignal.timeout(15000),
            cache: "no-store",
          })
          const json = await res.json().catch(() => ({}))
          if (!json.success) throw new Error(json.error || `Purchase returned HTTP ${res.status}`)
          Object.assign(status, json.data)
        }
      } catch (err: any) {
        statusError = err?.name === "TimeoutError" ? "Purchase did not respond in time" : err?.message || "Purchase unreachable"
      }
    }

    const data = indents.flatMap((r) => {
      const links = [...r.links].sort((a: any, b: any) => a.created_at.localeCompare(b.created_at)).map((l: any) => ({ ...l, status: status[l.pfms_indent_no] || null }))
      const linked = new Set(links.map((l) => nameKey(l.item_name)))
      const own = (r.items || []).filter((it: any) => !linked.has(nameKey(it.item_name))).flatMap((it: any) => {
        // Code first (names drift between systems), name as the fallback.
        const no = (r.pfms_indent_nos || []).find((n: string) => {
          const s = status[n]
          return s?.poNumber && !isDead(s) && ((it.item_code && it.item_code === s.itemCode) || nameKey(it.item_name) === nameKey(s.itemName))
        })
        return no ? [{ item_name: it.item_name, qty: it.qty, po_number: status[no].poNumber, pfms_indent_no: no, status: status[no] }] : []
      })
      return [...links, ...own].map((l) => ({ ...l, indent_creation_id: r.id, active: !isDead(l.status) }))
    })
    return NextResponse.json({ success: true, data, statusError })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/indent-creation/po-status exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
