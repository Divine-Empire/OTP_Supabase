import { getSupabaseAdmin } from "@/lib/supabase"

// Which CRM, if any, a login is. The CRMs are the `crm_name` options of lto_dropdown (managed in
// the Lead-To-Order Master > Dropdowns). A login whose full name — trimmed, upper-cased — equals one
// of them is that CRM and sees only that CRM's orders / clients. Any other login (admin, accounts,
// store, ...) is not a CRM and is not limited by CRM.
const normalize = (s: string | null | undefined) => (s || "").trim().toUpperCase()

let cache: { at: number; names: string[] } | null = null
const TTL_MS = 60_000

export async function crmNames(): Promise<string[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.names
  const { data, error } = await getSupabaseAdmin().from("lto_dropdown").select("value").eq("category", "crm_name")
  if (error) throw error
  const names = (data || []).map((r: any) => String(r.value || "").trim()).filter(Boolean)
  cache = { at: Date.now(), names }
  return names
}

// The CRM's name exactly as stored in otp_orders.crm_name, or null when the login is not a CRM.
export async function crmScopeFor(fullName: string | null | undefined): Promise<string | null> {
  const me = normalize(fullName)
  if (!me) return null
  const hit = (await crmNames()).find((n) => normalize(n) === me)
  return hit ?? null
}

// The CRM a "user" login is limited to; null for a HOD (Settings > HOD, else the linked login's flag), who sees every CRM.
export async function crmLimitFor(user: { full_name: string | null; is_hod: boolean | null; login_id: string | null }): Promise<string | null> {
  const crm = await crmScopeFor(user.full_name)
  if (!crm || user.is_hod) return null
  if (user.is_hod == null && user.login_id) {
    const { data } = await getSupabaseAdmin().from("login").select("is_hod").eq("id", user.login_id).maybeSingle()
    if (data?.is_hod) return null
  }
  return crm
}
