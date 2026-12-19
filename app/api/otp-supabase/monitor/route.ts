import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { fetchAllRows } from "@/lib/fetch-all"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"

// Warehouse Monitor's slim feed for Make Invoice + Packaging & Dispatch: only the columns the monitor shows
// (the stage pages' payloads carry whole orders and item lists). An order pending in Make Invoice is left out
// of Packaging & Dispatch, so it is counted in one stage only until its invoice is made.
const OC = ["id", "order_no", "quotation_number", "company_name", "crm_name", "order_location", "priority", "contact_person", "phone_number", "transport_mode"]
const flat = (o: any, extra: object) => ({
  orderId: o.id, orderNo: o.order_no, quotationNo: o.quotation_number, companyName: o.company_name, crmName: o.crm_name,
  orderLocation: o.order_location, urgent: o.priority === "urgent", contactPerson: o.contact_person, phone: o.phone_number, mode: o.transport_mode, ...extra,
})
// View rows hold the order as one jsonb column: pull each field out with a JSON path.
const viewOrder = (r: any) => Object.fromEntries(OC.map((c) => [c, r[`o_${c}`]]))
const viewCols = OC.map((c) => `o_${c}:order->>${c}`).join(",")

export async function GET(request: Request) {
  try {
    const supabase = getSupabaseAdmin()
    const [mi, fresh, draft, ver, access] = await Promise.all([
      fetchAllRows((from, to) => supabase.from("otp_v_make_invoice_pending").select(`id,items,${viewCols}`).order("id").range(from, to)),
      fetchAllRows((from, to) => supabase.from("otp_v_packaging_transport_fresh_pending").select(`id,items,invoice_number,packaging_transport_planned,${viewCols}`).order("id").range(from, to)),
      fetchAllRows((from, to) => supabase.from("otp_packaging_transport").select(`id,order:otp_orders(${OC.join(",")}),makeInvoice:otp_make_invoice(items,invoice_number,packaging_transport_planned),queue:otp_pre_invoice_queue(items)`).eq("status", "draft").order("id").range(from, to)),
      supabase.from("otp_monitor_version").select("version").single(),
      requestAccess(request),
    ])
    const miRows = mi.map((r: any) => flat(viewOrder(r), { id: r.id, items: r.items?.length || 0 }))
    const inInvoicing = new Set(miRows.map((r) => r.orderId))
    const pk = [
      ...draft.map((r: any) => flat(r.order || {}, { id: r.id, items: (r.makeInvoice?.items || r.queue?.items || []).length, sub: "Dispatch", invoiceNo: r.makeInvoice?.invoice_number || "", planned: r.makeInvoice?.packaging_transport_planned || null })),
      ...fresh.map((r: any) => flat(viewOrder(r), { id: r.id, items: r.items?.length || 0, sub: "Packaging", invoiceNo: r.invoice_number || "", planned: r.packaging_transport_planned || null })),
    ].filter((r) => !inInvoicing.has(r.orderId))
    return NextResponse.json({ success: true, version: ver.error ? null : Number(ver.data.version), mi: scopeRowsByAccess(miRows, access), pk: scopeRowsByAccess(pk, access) }, { headers: { "Cache-Control": "no-store" } })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/monitor exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
