import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { requestAccess, type RequestAccess } from "@/lib/request-access"
import { REGISTRATION_MAX_BYTES, REGISTRATION_TYPES } from "@/lib/client-registration"

// The client's Registration Form, in the private bucket client-registration-forms (Database/116).
//   GET   ?uuid=               -> redirects to a short-lived link of the file (whoever may see the client)
//   POST  { uuid, type, size } -> signed upload URL; the browser sends the file straight to storage
//                                 (a 10 MB PDF is over the 4.5 MB request limit of a Vercel function)
//   PATCH { uuid, path }       -> saves the uploaded file on the client and removes the replaced one
// Upload / replace: admin for every client, a CRM login for its own clients only.
const BUCKET = "client-registration-forms"
const LINK_SECONDS = 300

const fail = (error: string, status: number) => NextResponse.json({ success: false, error }, { status })

async function findClient(access: RequestAccess, uuid: unknown) {
  if (typeof uuid !== "string" || !/^[0-9a-f-]{36}$/i.test(uuid)) return null
  let q = getSupabaseAdmin().from("lto_client_master").select("uuid, registration_attachment").eq("uuid", uuid)
  if (access.crmScoped) q = q.in("crm_name", access.crmNames)
  const { data, error } = await q.maybeSingle()
  if (error) throw error
  return data
}

export async function GET(request: Request) {
  try {
    const access = await requestAccess(request)
    if (!access.userId) return fail("Not signed in", 401)
    const client = await findClient(access, new URL(request.url).searchParams.get("uuid"))
    if (!client?.registration_attachment) return fail("Registration form not found", 404)
    const { data, error } = await getSupabaseAdmin().storage.from(BUCKET).createSignedUrl(client.registration_attachment, LINK_SECONDS)
    if (error) throw error
    return NextResponse.redirect(data.signedUrl, { headers: { "Cache-Control": "no-store" } })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/client-master/registration exception:", err)
    return fail(err.message, 500)
  }
}

export async function POST(request: Request) {
  try {
    const access = await requestAccess(request)
    if (!access.userId) return fail("Not signed in", 401)
    if (!access.isAdmin && !access.crmScoped) return fail("Only the client's CRM or an admin can upload the form", 403)
    const { uuid, type, size } = await request.json()
    const ext = Object.hasOwn(REGISTRATION_TYPES, type) ? REGISTRATION_TYPES[type] : null
    if (!ext) return fail("Upload a JPG, PNG, WebP or PDF file", 400)
    if (!(size > 0 && size <= REGISTRATION_MAX_BYTES)) return fail("The file must be 10 MB or smaller", 400)
    const client = await findClient(access, uuid)
    if (!client) return fail("Client not found", 404)
    const { data, error } = await getSupabaseAdmin().storage.from(BUCKET).createSignedUploadUrl(`${client.uuid}/${Date.now()}.${ext}`)
    if (error) throw error
    return NextResponse.json({ success: true, url: data.signedUrl, path: data.path })
  } catch (err: any) {
    console.error("POST /api/otp-supabase/client-master/registration exception:", err)
    return fail(err.message, 500)
  }
}

export async function PATCH(request: Request) {
  try {
    const access = await requestAccess(request)
    if (!access.userId) return fail("Not signed in", 401)
    if (!access.isAdmin && !access.crmScoped) return fail("Only the client's CRM or an admin can upload the form", 403)
    const { uuid, path } = await request.json()
    const client = await findClient(access, uuid)
    if (!client) return fail("Client not found", 404)
    const [folder, name, ...rest] = String(path).split("/")
    if (folder !== client.uuid || !name || rest.length) return fail("Invalid file", 400)
    const supabase = getSupabaseAdmin()
    const bucket = supabase.storage.from(BUCKET)
    const { data: files, error: listError } = await bucket.list(client.uuid)
    if (listError) throw listError
    if (!files.some((f) => f.name === name)) return fail("The file was not uploaded, try again", 400)

    const { error } = await supabase.from("lto_client_master").update({ registration_attachment: path }).eq("uuid", client.uuid)
    if (error) throw error
    // The folder is this client's own: whatever else is in it was replaced, or uploaded and never saved.
    const old = files.filter((f) => f.name !== name).map((f) => `${client.uuid}/${f.name}`)
    if (old.length) {
      const { error: removeError } = await bucket.remove(old)
      if (removeError) console.error("Old registration form not removed:", removeError)
    }
    return NextResponse.json({ success: true, path })
  } catch (err: any) {
    console.error("PATCH /api/otp-supabase/client-master/registration exception:", err)
    return fail(err.message, 500)
  }
}
