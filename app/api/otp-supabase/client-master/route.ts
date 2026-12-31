import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { requestAccess } from "@/lib/request-access"
import { crmNames } from "@/lib/crm-scope"
import { registrationPending } from "@/lib/client-registration"

// Read-only Client Master (Lead-To-Order's lto_client_master, same Supabase project). A login that is
// one of the CRMs (lib/crm-scope.ts) gets only the companies assigned to that CRM (crm_name);
// admins and every other login get all companies. Nothing here writes (the Registration Form does: ./registration).
const SELECT_COLS =
  "uuid, company_name, client_type, crm_name, sc_name, service_crm_name, client_name, client_mobile_number, gst_number, state, state_code, billing_address, company_group_name, client_code, credit_days, credit_limit, total_orders, registration_attachment"
const MAX_PAGE_SIZE = 200
const CONTACT_MATCH_LIMIT = 100
const CLIENT_TYPES = ["Existing", "New", "Lost"]

// A search term is matched literally: % and _ are LIKE wildcards, `,()"` would break or=(...).
const likeTerm = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`).replace(/[,()"]/g, " ")

export async function GET(request: Request) {
  try {
    const access = await requestAccess(request)
    if (!access.userId) return NextResponse.json({ success: false, error: "Not signed in" }, { status: 401 })
    const supabase = getSupabaseAdmin()
    const sp = new URL(request.url).searchParams

    // One company's contact persons (with birthday / anniversary), for the View dialog.
    const contactsFor = sp.get("contactsFor")
    if (contactsFor) {
      let own = supabase.from("lto_client_master").select("uuid").eq("uuid", contactsFor)
      if (access.crmScoped) own = own.in("crm_name", access.crmNames)
      const { data: company, error: companyError } = await own.maybeSingle()
      if (companyError) throw companyError
      if (!company) return NextResponse.json({ success: false, error: "Not found" }, { status: 404 })
      const { data: people, error: peopleError } = await supabase
        .from("lto_client_contacts")
        .select("id, person_name, mobile, email, designation, is_primary, created_at")
        .eq("client_id", contactsFor)
        .order("is_primary", { ascending: false })
        .order("created_at", { ascending: true })
      if (peopleError) throw peopleError
      const ids = (people || []).map((p: any) => p.id)
      const { data: events, error: eventsError } = ids.length
        ? await supabase.from("lto_client_contact_events").select("contact_id, event_type, event_date").in("contact_id", ids)
        : { data: [], error: null }
      if (eventsError) throw eventsError
      return NextResponse.json({
        success: true,
        canUpload: access.isAdmin || access.crmScoped, // same rule as ./registration
        data: (people || []).map((p: any) => ({
          ...p,
          events: (events || []).filter((e: any) => e.contact_id === p.id),
        })),
      })
    }

    const pageSize = Math.min(Math.max(Number(sp.get("pageSize")) || 50, 1), MAX_PAGE_SIZE)
    const page = Math.max(Number(sp.get("page")) || 1, 1)
    const from = (page - 1) * pageSize
    const search = (sp.get("search") || "").trim().slice(0, 80)
    const clientType = sp.get("clientType") || ""
    const crms = (sp.get("crms") || "").split(",").filter(Boolean)

    let q = supabase
      .from("lto_client_master_list")
      .select(SELECT_COLS, { count: "exact" })
      .order("company_name", { ascending: true })
      .order("gst_number", { ascending: true })
    if (access.crmScoped) q = q.in("crm_name", access.crmNames)
    else if (crms.length) q = q.in("crm_name", crms)
    if (clientType === "registration-pending") q = registrationPending(q)
    else if (CLIENT_TYPES.includes(clientType)) q = q.eq("client_type", clientType)
    if (search) {
      const like = `%${likeTerm(search)}%`
      // Contact persons live in their own table: also match the companies whose person matches.
      const { data: people, error: peopleError } = await supabase
        .from("lto_client_contacts")
        .select("client_id")
        .or(`person_name.ilike."${like}",mobile.ilike."${like}"`)
        .limit(CONTACT_MATCH_LIMIT)
      if (peopleError) throw peopleError
      const ids = [...new Set((people || []).map((p: any) => p.client_id).filter(Boolean))]
      const parts = [`company_name.ilike."${like}"`, `gst_number.ilike."${like}"`]
      if (ids.length) parts.push(`uuid.in.(${ids.join(",")})`)
      q = q.or(parts.join(","))
    }
    const { data, error, count } = await q.range(from, from + pageSize - 1)
    if (error) throw error
    return NextResponse.json({ success: true, data: data || [], total: count ?? 0, page, pageSize, facets: { crms: access.crmScoped ? access.crmNames : [...new Set(await crmNames())].sort() } })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/client-master exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
