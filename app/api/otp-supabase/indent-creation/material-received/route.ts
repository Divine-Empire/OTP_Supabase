import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"

// Records the received qty of an indent's items (Database/118): it moves to History and queues the
// order back into Packing List's own Pending (as a "repeat" scan); the rest stays in Material
// Receiving. Actual physical stock only ever gets confirmed at that next Packing List scan — this is
// just the paperwork/vendor-side signal.
export async function POST(request: Request) {
  try {
    const { indentId, items } = (await request.json()) as { indentId?: string; items?: { item_name: string; qty: number }[] }
    if (!indentId || !Array.isArray(items) || items.length === 0 || items.some((it) => typeof it?.item_name !== "string" || !it.item_name.trim() || typeof it.qty !== "number" || !(it.qty > 0))) {
      return NextResponse.json({ success: false, error: "Select at least one received item and enter its qty" }, { status: 400 })
    }

    const supabase = getSupabaseAdmin()
    const access = await requestAccess(request)
    const { data: row, error: rowError } = await supabase
      .from("otp_indent_creation")
      .select("id, order:otp_orders(crm_name, order_location)")
      .eq("id", indentId)
      .maybeSingle()
    if (rowError) throw rowError
    if (!row || scopeRowsByAccess([row], access).length === 0) {
      return NextResponse.json({ success: false, error: "Indent record not found" }, { status: 404 })
    }

    const { data: pending, error } = await supabase.rpc("otp_receive_indent_qty", { p_indent_id: indentId, p_received: items, p_by: access.actorName })
    // P0001 = the function's own message (closed meanwhile / qty more than pending).
    if (error?.code === "P0001") return NextResponse.json({ success: false, error: error.message }, { status: 409 })
    if (error) throw error
    return NextResponse.json({ success: true, pending })
  } catch (err: any) {
    console.error("POST /api/otp-supabase/indent-creation/material-received exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
