import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { fetchAllRows } from "@/lib/fetch-all"
import { nameKey } from "@/lib/packed-qty"

// Server-to-server link for PFMS's PO Entry (outside /api/otp-supabase, so no browser
// session; see proxy.ts). Fails closed: no PFMS_LINK_KEY configured = every call refused.
//   GET  ?codes=A,B&names=x|y  -> OTP indent items still awaiting material, for those items
//   POST {poNumber, by, rows}  -> records which OTP items a PO line covers (otp_allocate_po)
function denied(request: Request) {
  const key = process.env.PFMS_LINK_KEY
  return !key || request.headers.get("x-api-key") !== key
}

export async function GET(request: Request) {
  if (denied(request)) return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 })
  try {
    const { searchParams } = new URL(request.url)
    const codes = new Set((searchParams.get("codes") || "").split(",").map((c) => c.trim().toLowerCase()).filter(Boolean))
    const names = new Set((searchParams.get("names") || "").split("|").map(nameKey).filter(Boolean))
    if (codes.size === 0 && names.size === 0) return NextResponse.json({ success: true, data: [] })

    const supabase = getSupabaseAdmin()
    // Material Receiving tab = indent raised, material not yet received.
    const rows = await fetchAllRows((from, to) =>
      supabase
        .from("otp_indent_creation")
        .select("id, items, pfms_indent_nos, created_at, order:otp_orders(order_no, crm_name, company_name)")
        .not("indent_created_at", "is", null)
        .is("material_received", null)
        .order("created_at")
        .order("id")
        .range(from, to)
    )
    const ids = rows.map((r: any) => r.id)
    const allocs = ids.length
      ? await fetchAllRows((from, to) =>
          supabase.from("otp_indent_po_allocation").select("id, indent_creation_id, item_name, qty").in("indent_creation_id", ids).order("id").range(from, to)
        )
      : []
    const allocated = new Map<string, number>()
    for (const a of allocs as any[]) {
      const k = `${a.indent_creation_id}|${nameKey(a.item_name)}`
      allocated.set(k, (allocated.get(k) || 0) + Number(a.qty))
    }

    const data = []
    for (const r of rows as any[]) {
      for (const it of r.items || []) {
        // Code first (names drift between systems), name as the fallback.
        if (!codes.has(String(it.item_code || "").trim().toLowerCase()) && !names.has(nameKey(it.item_name))) continue
        const qty = Number(it.qty) || 0
        const done = allocated.get(`${r.id}|${nameKey(it.item_name)}`) || 0
        if (qty - done <= 0) continue
        data.push({
          indentCreationId: r.id,
          orderNo: r.order?.order_no || "",
          crmName: r.order?.crm_name || "",
          companyName: r.order?.company_name || "",
          itemCode: it.item_code || "",
          itemName: it.item_name,
          qty,
          allocated: done,
          pending: qty - done,
          ownIndentNos: r.pfms_indent_nos || [],
        })
      }
    }
    return NextResponse.json({ success: true, data })
  } catch (err: any) {
    console.error("GET /api/pfms-link exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

export async function POST(request: Request) {
  if (denied(request)) return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 })
  try {
    const { poNumber, by, rows } = (await request.json()) as { poNumber?: string; by?: string; rows?: any[] }
    if (!poNumber?.trim() || !Array.isArray(rows) || rows.length === 0) {
      return NextResponse.json({ success: false, error: "poNumber and rows are required" }, { status: 400 })
    }
    // Validation and inserts run in one transaction inside the function (Database/104).
    const { data, error } = await getSupabaseAdmin().rpc("otp_allocate_po", { p_po_number: poNumber, p_by: by || null, p_rows: rows })
    if (error) return NextResponse.json({ success: false, error: error.message }, { status: 400 })
    return NextResponse.json({ success: true, allocated: data })
  } catch (err: any) {
    console.error("POST /api/pfms-link exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
