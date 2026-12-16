import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { requestAccess } from "@/lib/request-access"
import { crmNames } from "@/lib/crm-scope"
import { ORDER_LOCATIONS } from "@/lib/locations"

// The 8 Dashboard cards from otp_dashboard_metrics() (Database/105). Filters come as repeated
// ?crm= / ?location= params; "*" = all, absent = the caller's default. A CRM login defaults to its
// own CRM but may look at any CRM; location is pinned to the login's own location (never from the
// browser). Response: counts + the filters applied (null = all) + the dropdown options.
export async function GET(request: Request) {
  try {
    const access = await requestAccess(request)
    const sp = new URL(request.url).searchParams
    const pick = (key: string, fallback: string[] | null, options: string[]) => {
      const v = sp.getAll(key)
      if (!v.length) return fallback
      if (v.includes("*")) return null
      const ok = v.filter((x) => options.includes(x))
      return ok.length ? ok : fallback
    }

    const crmOptions = [...new Set(await crmNames())].sort()
    const locOptions = access.location ? [access.location] : ORDER_LOCATIONS.map((l) => l.label)
    const crms = pick("crm", access.crmScoped ? access.crmNames : null, crmOptions)
    const locations = access.location ? [access.location] : pick("location", null, locOptions)

    const { data, error } = await getSupabaseAdmin().rpc("otp_dashboard_metrics", { p_crms: crms, p_locations: locations })
    if (error) throw error
    return NextResponse.json({ success: true, data, applied: { crms, locations }, options: { crms: crmOptions, locations: locOptions } })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/dashboard exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
