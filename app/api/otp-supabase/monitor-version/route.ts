import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"

// Warehouse Monitor's change check: a 1-row counter bumped by DB triggers (Database/109), so polling it is
// nearly free. The monitor reloads its three lists only when this number moves.
export async function GET() {
  try {
    const { data, error } = await getSupabaseAdmin().from("otp_monitor_version").select("version").single()
    if (error) throw error
    return NextResponse.json({ success: true, version: Number(data.version) }, { headers: { "Cache-Control": "no-store" } })
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
