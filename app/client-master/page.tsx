"use client"

import { useEffect, useState } from "react"
import { Eye, Loader2, Upload } from "lucide-react"
import { MainLayout } from "@/components/layout/main-layout"
import { Button } from "@/components/ui/button"
import { TableCell, TableRow } from "@/components/ui/table"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useServerHistory } from "@/hooks/use-server-history"
import { FilterSearch, DataTable, StatusBadge } from "@/components/shared"
import type { StatusTone } from "@/components/shared"
import { MultiSelect } from "@/components/dashboard/multi-select"
import { compressImage } from "@/lib/compress-image"
import { stageDeepLink } from "@/lib/deep-link"
import { REGISTRATION_MAX_BYTES, REGISTRATION_TYPES } from "@/lib/client-registration"

// The Lead-To-Order client master, read-only except the Registration Form (admin, and a CRM for its own clients). A CRM login sees only the companies assigned to
// that CRM; everyone else sees all (decided by the server, app/api/otp-supabase/client-master).
const TONE: Record<string, StatusTone> = { Existing: "success", New: "info", Lost: "danger" }
const CLIENT_TYPES = ["Existing", "New", "Lost"]
const DASH = <span className="text-muted-foreground">-</span>
const text = (v: any) => (v === null || v === undefined || v === "" ? DASH : String(v))
const EVENT_LABEL: Record<string, string> = { birthday: "Birthday", marriage_anniversary: "Marriage Anniversary" }

const REGISTRATION_URL = "/api/otp-supabase/client-master/registration"
async function sendJson(method: string, body: object) {
  const json = await (await fetch(REGISTRATION_URL, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json()
  if (!json.success) throw new Error(json.error || "Upload failed")
  return json
}

// Registration Form of one client: view, upload, replace. Images are compressed first; PDFs go as they are.
function RegistrationForm({ row, canUpload, onSaved }: { row: any; canUpload: boolean; onSaved: (path: string) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const saved = !!row.registration_attachment

  const upload = async (picked: File) => {
    setError(null)
    if (!REGISTRATION_TYPES[picked.type]) return setError("Upload a JPG, PNG, WebP or PDF file")
    setBusy(true)
    try {
      const file = await compressImage(picked)
      if (file.size > REGISTRATION_MAX_BYTES) throw new Error("The file must be 10 MB or smaller")
      const { url, path } = await sendJson("POST", { uuid: row.uuid, type: file.type, size: file.size })
      const put = await fetch(url, { method: "PUT", headers: { "Content-Type": file.type }, body: file })
      if (!put.ok) throw new Error("The file could not be uploaded, try again")
      await sendJson("PATCH", { uuid: row.uuid, path })
      onSaved(path)
    } catch (e: any) {
      setError(e.message || "Upload failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border p-2.5">
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold">Registration Form</h3>
        <p className="text-xs text-muted-foreground">{saved ? "Uploaded" : "Not uploaded"}{canUpload && ". JPG, PNG, WebP or PDF, up to 10 MB"}</p>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>
      {saved && (
        <Button size="sm" variant="outline" className="gap-1.5" asChild>
          <a href={`${REGISTRATION_URL}?uuid=${row.uuid}`} target="_blank" rel="noreferrer"><Eye className="h-3.5 w-3.5" aria-hidden="true" /> View</a>
        </Button>
      )}
      {canUpload && (
        <Button size="sm" variant={saved ? "outline" : "default"} className="gap-1.5" asChild>
          <label className={`cursor-pointer focus-within:ring-2 focus-within:ring-ring ${busy ? "pointer-events-none opacity-60" : ""}`}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Upload className="h-3.5 w-3.5" aria-hidden="true" />}
            {busy ? "Uploading..." : saved ? "Replace" : "Upload"}
            <input
              type="file"
              className="sr-only"
              aria-label={`${saved ? "Replace" : "Upload"} registration form`}
              accept={Object.keys(REGISTRATION_TYPES).join(",")}
              disabled={busy}
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f) }}
            />
          </label>
        </Button>
      )}
    </div>
  )
}

const HEADERS = [
  { key: "view", label: "View" },
  { key: "company_name", label: "Company Name", minWidth: "220px" },
  { key: "client_type", label: "Client Type" },
  { key: "crm_name", label: "CRM Name", minWidth: "150px" },
  { key: "client_name", label: "Primary Contact", minWidth: "150px" },
  { key: "client_mobile_number", label: "Mobile", minWidth: "130px" },
  { key: "gst_number", label: "GST Number", minWidth: "160px" },
  { key: "state", label: "State" },
  { key: "state_code", label: "State Code" },
  { key: "billing_address", label: "Billing Address", minWidth: "260px" },
  { key: "company_group_name", label: "Company Group Name", minWidth: "180px" },
]

export default function ClientMasterPage() {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [search, setSearch] = useState("")
  const [clientType, setClientType] = useState("all")
  const [crms, setCrms] = useState<string[]>([]) // empty = all
  const [ready, setReady] = useState(false)
  const [viewRow, setViewRow] = useState<any>(null)
  const [canUpload, setCanUpload] = useState(false)
  const [contacts, setContacts] = useState<any[] | null>(null)
  const [contactsError, setContactsError] = useState<string | null>(null)

  // Opened from the dashboard's "registration forms pending" (?registration=pending&crm=...).
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("registration") === "pending") setClientType("registration-pending")
    setCrms(stageDeepLink().crms)
    setReady(true)
  }, [])

  const list = useServerHistory({
    url: "/api/otp-supabase/client-master",
    active: ready,
    page,
    pageSize,
    search,
    extra: { clientType, crms: crms.join(",") },
  })
  const crmOptions = list.facets.crms || []

  const openView = async (row: any) => {
    setViewRow(row)
    setContacts(null)
    setContactsError(null)
    setCanUpload(false)
    try {
      const res = await fetch(`/api/otp-supabase/client-master?contactsFor=${encodeURIComponent(row.uuid)}`)
      const json = await res.json()
      if (!json.success) throw new Error(json.error || "Failed to load contacts")
      setContacts(json.data || [])
      setCanUpload(json.canUpload)
    } catch (e: any) {
      setContactsError(e.message || "Failed to load contacts")
    }
  }

  const typeBadge = (t: string) => (t ? <StatusBadge tone={TONE[t] || "neutral"}>{t}</StatusBadge> : DASH)
  const viewButton = (row: any) => (
    <Button size="sm" variant="outline" className="h-7 px-2" onClick={() => openView(row)} aria-label={`View ${row.company_name || "company"}`}>
      <Eye className="h-3.5 w-3.5" aria-hidden="true" />
    </Button>
  )

  return (
    <MainLayout fitViewport>
      <div className="flex flex-col flex-1 min-h-0 gap-3">
        <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <FilterSearch
            value={search}
            onChange={(v: string) => { setSearch(v); setPage(1) }}
            placeholder="Search by company, GST, contact person or mobile..."
            className="min-w-0 basis-full sm:flex-1 sm:basis-0"
          />
          {crmOptions.length > 1 && (
            <MultiSelect
              label="CRMs"
              options={crmOptions}
              value={crms.length ? crms : crmOptions}
              onChange={(v) => { setCrms(v.length === crmOptions.length ? [] : v); setPage(1) }}
            />
          )}
          <select
            aria-label="Client Type"
            value={clientType}
            onChange={(e) => { setClientType(e.target.value); setPage(1) }}
            className="h-9 w-auto min-w-0 flex-1 sm:flex-none rounded-md border border-input bg-card px-2 text-sm"
          >
            <option value="all">All Client Types</option>
            {CLIENT_TYPES.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
            <option value="registration-pending">New, form pending</option>
          </select>
        </div>

        <div className="flex-1 flex flex-col min-h-0">
          <DataTable
            headers={HEADERS}
            data={list.rows as any[]}
            keyExtractor={(r: any) => r.uuid}
            loading={list.loading}
            error={list.error}
            onRetry={list.reload}
            emptyTitle="No clients found"
            currentPage={page}
            itemsPerPage={pageSize}
            totalResults={list.total}
            totalPages={Math.ceil(list.total / pageSize) || 1}
            onPageChange={setPage}
            onItemsPerPageChange={(n: number) => { setPageSize(n); setPage(1) }}
            renderRow={(r: any) => (
              <TableRow key={r.uuid} className="hover:bg-secondary/50 transition-colors">
                <TableCell className="px-3.5 py-2 align-middle">{viewButton(r)}</TableCell>
                <TableCell className="px-3.5 py-2 text-xs font-semibold align-middle">{text(r.company_name)}</TableCell>
                <TableCell className="px-3.5 py-2 text-xs align-middle">{typeBadge(r.client_type)}</TableCell>
                <TableCell className="px-3.5 py-2 text-xs align-middle">{text(r.crm_name)}</TableCell>
                <TableCell className="px-3.5 py-2 text-xs align-middle">{text(r.client_name)}</TableCell>
                <TableCell className="px-3.5 py-2 text-xs align-middle">{text(r.client_mobile_number)}</TableCell>
                <TableCell className="px-3.5 py-2 text-xs align-middle">{text(r.gst_number)}</TableCell>
                <TableCell className="px-3.5 py-2 text-xs align-middle">{text(r.state)}</TableCell>
                <TableCell className="px-3.5 py-2 text-xs align-middle">{text(r.state_code)}</TableCell>
                <TableCell className="px-3.5 py-2 text-xs align-middle max-w-[300px]"><div className="truncate" title={r.billing_address || ""}>{text(r.billing_address)}</div></TableCell>
                <TableCell className="px-3.5 py-2 text-xs align-middle">{text(r.company_group_name)}</TableCell>
              </TableRow>
            )}
            renderCard={(r: any) => (
              <div className="rounded-lg border bg-card p-4 space-y-2 shadow-sm">
                <div className="flex items-center gap-2 border-b pb-2">
                  <p className="min-w-0 flex-1 break-words text-sm font-semibold leading-snug">{text(r.company_name)}</p>
                  {viewButton(r)}
                </div>
                <dl className="space-y-1.5 text-sm">
                  {[
                    ["Client Type", typeBadge(r.client_type)],
                    ["CRM Name", text(r.crm_name)],
                    ["Primary Contact", text(r.client_name)],
                    ["Mobile", text(r.client_mobile_number)],
                    ["GST Number", text(r.gst_number)],
                    ["State", text(r.state)],
                    ["Billing Address", text(r.billing_address)],
                  ].map(([label, value]) => (
                    <div key={label as string} className="flex items-start justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">{label}</dt>
                      <dd className="min-w-0 break-words text-right font-medium">{value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          />
        </div>

        <Dialog open={!!viewRow} onOpenChange={(o) => { if (!o) setViewRow(null) }}>
          <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="break-words">{viewRow?.company_name}</DialogTitle>
              <DialogDescription>Client details</DialogDescription>
            </DialogHeader>
            {viewRow && (
              <div className="space-y-4 text-sm">
                <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
                  {[
                    ["Client Type", typeBadge(viewRow.client_type)],
                    ["Client Code", text(viewRow.client_code)],
                    ["CRM Name", text(viewRow.crm_name)],
                    ["SC Name", text(viewRow.sc_name)],
                    ["Service CRM", text(viewRow.service_crm_name)],
                    ["Total Orders", text(viewRow.total_orders)],
                    ["GST Number", text(viewRow.gst_number)],
                    ["State / Code", `${viewRow.state || "-"} / ${viewRow.state_code || "-"}`],
                    ["Credit Days", text(viewRow.credit_days)],
                    ["Credit Limit", text(viewRow.credit_limit)],
                    ["Company Group", text(viewRow.company_group_name)],
                  ].map(([label, value]) => (
                    <div key={label as string} className="flex justify-between gap-3 border-b pb-1.5">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="min-w-0 break-words text-right font-medium">{value}</dd>
                    </div>
                  ))}
                  <div className="sm:col-span-2">
                    <dt className="text-muted-foreground">Billing Address</dt>
                    <dd className="whitespace-pre-wrap break-words font-medium">{text(viewRow.billing_address)}</dd>
                  </div>
                </dl>
                <RegistrationForm
                  key={viewRow.uuid}
                  row={viewRow}
                  canUpload={canUpload}
                  onSaved={(path) => {
                    setViewRow((r: any) => (r?.uuid === viewRow.uuid ? { ...r, registration_attachment: path } : r))
                    list.reload()
                  }}
                />
                <div>
                  <h3 className="mb-2 text-sm font-semibold">Contact Persons</h3>
                  {contactsError ? (
                    <p className="text-destructive">{contactsError}</p>
                  ) : contacts === null ? (
                    <p className="text-muted-foreground">Loading...</p>
                  ) : contacts.length === 0 ? (
                    <p className="text-muted-foreground">No contact persons</p>
                  ) : (
                    <ul className="space-y-2">
                      {contacts.map((c) => (
                        <li key={c.id} className="rounded-md border p-2.5">
                          <p className="font-medium">
                            {c.person_name || "(no name)"}
                            {c.is_primary && <span className="ml-2 text-xs text-primary">Primary</span>}
                            {c.designation && <span className="ml-2 text-xs text-muted-foreground">{c.designation}</span>}
                          </p>
                          <p className="text-xs text-muted-foreground break-words">
                            {[c.mobile, c.email].filter(Boolean).join(" · ") || "-"}
                          </p>
                          {c.events?.length > 0 && (
                            <p className="text-xs text-muted-foreground">
                              {c.events.map((e: any) => `${EVENT_LABEL[e.event_type] || e.event_type}: ${e.event_date}`).join(" · ")}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </DialogContent>
        </Dialog>
      </div>
    </MainLayout>
  )
}
