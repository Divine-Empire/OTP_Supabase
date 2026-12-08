"use client"

import { useState } from "react"
import { Eye } from "lucide-react"
import { MainLayout } from "@/components/layout/main-layout"
import { Button } from "@/components/ui/button"
import { TableCell, TableRow } from "@/components/ui/table"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useServerHistory } from "@/hooks/use-server-history"
import { FilterSearch, DataTable, StatusBadge } from "@/components/shared"
import type { StatusTone } from "@/components/shared"

// Read-only view of the Lead-To-Order client master. A CRM login sees only the companies assigned to
// that CRM; everyone else sees all (decided by the server, app/api/otp-supabase/client-master).
const TONE: Record<string, StatusTone> = { Existing: "success", New: "info", Lost: "danger" }
const CLIENT_TYPES = ["Existing", "New", "Lost"]
const DASH = <span className="text-muted-foreground">-</span>
const text = (v: any) => (v === null || v === undefined || v === "" ? DASH : String(v))
const EVENT_LABEL: Record<string, string> = { birthday: "Birthday", marriage_anniversary: "Marriage Anniversary" }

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
  const [viewRow, setViewRow] = useState<any>(null)
  const [contacts, setContacts] = useState<any[] | null>(null)
  const [contactsError, setContactsError] = useState<string | null>(null)

  const list = useServerHistory({
    url: "/api/otp-supabase/client-master",
    active: true,
    page,
    pageSize,
    search,
    extra: { clientType },
  })

  const openView = async (row: any) => {
    setViewRow(row)
    setContacts(null)
    setContactsError(null)
    try {
      const res = await fetch(`/api/otp-supabase/client-master?contactsFor=${encodeURIComponent(row.uuid)}`)
      const json = await res.json()
      if (!json.success) throw new Error(json.error || "Failed to load contacts")
      setContacts(json.data || [])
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
        <div className="flex flex-nowrap items-center gap-2">
          <FilterSearch
            value={search}
            onChange={(v: string) => { setSearch(v); setPage(1) }}
            placeholder="Search by company, GST, contact person or mobile..."
            className="min-w-0 flex-1"
          />
          <select
            aria-label="Client Type"
            value={clientType}
            onChange={(e) => { setClientType(e.target.value); setPage(1) }}
            className="h-9 w-auto min-w-0 max-w-[48%] shrink-0 rounded-md border border-input bg-card px-2 text-sm"
          >
            <option value="all">All Client Types</option>
            {CLIENT_TYPES.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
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
              <DialogDescription>Read-only client details</DialogDescription>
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
