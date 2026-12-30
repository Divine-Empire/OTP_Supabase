import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { requestAccess } from "@/lib/request-access"
import { crmNames, crmScopeFor } from "@/lib/crm-scope"
import { ORDER_LOCATIONS } from "@/lib/locations"

// The CRM Dashboard cards from otp_dashboard_crm() (Database/114). Filters come as repeated
// ?crm= / ?location= params; "*" = all, absent = the caller's default. A CRM defaults to its own CRM
// but may look at any CRM; location is pinned to the login's own location (never from the browser).
// "Is a CRM" follows job_role (otp_users, else the linked login), not role: an OTP admin whose
// job_role is crm still lands on their own numbers. HOD / admin job_role = whole team by default.
// Response: { total, byCrm } counts + the filters applied (null = all) + the dropdown options.
async function dashboardRole(userId: string | null) {
  if (!userId) return { jobRole: null as string | null, isHod: false, fullName: null as string | null }
  const db = getSupabaseAdmin()
  const { data: u } = await db.from("otp_users").select("full_name, job_role, is_hod, login_id").eq("id", userId).maybeSingle()
  const { data: l } = u?.login_id && (!u.job_role || u.is_hod == null)
    ? await db.from("login").select("job_role, is_hod").eq("id", u.login_id).maybeSingle()
    : { data: null }
  return { jobRole: u?.job_role || l?.job_role || null, isHod: (u?.is_hod ?? l?.is_hod) === true, fullName: u?.full_name ?? null }
}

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

    const role = await dashboardRole(access.userId)
    const ownCrm = role.jobRole === "crm" && !role.isHod ? await crmScopeFor(role.fullName) : null
    const defaultCrms = ownCrm ? [ownCrm] : access.crmScoped ? access.crmNames : null

    const crmOptions = [...new Set(await crmNames())].sort()
    const locOptions = access.location ? [access.location] : ORDER_LOCATIONS.map((l) => l.label)
    const crms = pick("crm", defaultCrms, crmOptions)
    const locations = access.location ? [access.location] : pick("location", null, locOptions)

    const { data, error } = await getSupabaseAdmin().rpc("otp_dashboard_crm", { p_crms: crms, p_locations: locations })
    if (error) throw error
    return NextResponse.json({ success: true, data, applied: { crms, locations }, options: { crms: crmOptions, locations: locOptions } })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/dashboard exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
