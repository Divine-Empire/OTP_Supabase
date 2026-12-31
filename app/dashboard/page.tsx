"use client"

import { Fragment, useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { RefreshCw } from "lucide-react"
import { useAuth } from "@/components/auth-provider"
import { Button } from "@/components/ui/button"
import { DelayReportCard } from "@/components/dashboard/delay-report-card"
import { ErrorDisplay } from "@/components/dashboard/error-display"
import { LoadingSpinner } from "@/components/dashboard/loading-spinner"
import { MultiSelect } from "@/components/dashboard/multi-select"
import { MainLayout } from "@/components/layout/main-layout"

// `key` = key prefix of otp_dashboard_crm (Database/114). `step` = the stage page (path and access step) its
// numbers open, on `tab` (default pending); only for pages that read ?due= / ?crm= / ?location= (lib/deep-link.ts).
type Counts = Record<string, number>
type Pair = readonly [done: number, target: number]
interface Stage { key: string; title: string; note: string; step: string; tab?: string }
const CRM_STAGES: Stage[] = [
  { key: "accept", title: "Order Acceptable", note: "Orders accepted out of planned", step: "order-acceptable" },
  { key: "indent", title: "Indent Generation", note: "Indents raised or rejected", step: "indent-creation" },
  { key: "recv", title: "Material Receiving", note: "Orders received out of planned", step: "indent-creation", tab: "material-received" },
  { key: "preinv", title: "Pre-Invoice", note: "Pre-Invoices submitted out of received", step: "pre-invoice" },
  { key: "deliv", title: "Orders Delivered", note: "Reports filed (overdue since 1 Dec)", step: "delivery-report" },
]
const ACCOUNTS_STAGES: Stage[] = [
  { key: "inv", title: "Make Invoice", note: "Invoices made out of planned", step: "make-invoice" },
  { key: "pi", title: "Pro-Forma Invoice", note: "PIs made out of planned", step: "proforma-invoice" },
  { key: "dn", title: "Delivery Note (Inv.)", note: "Delivery Notes made out of planned", step: "delivery-note-for-invoice" },
]
const rupees = (n = 0) => `₹${n.toLocaleString("en-IN")}`

// The parts of the page a login can get (`views` of the API), in this order. `columns` = the breakdown's plain figures, before the stages.
type View = "crm" | "accounts"
interface Column { key: string; title: string; text?: (n?: number) => string }
const VIEWS: Record<View, { breakdown: string; stages: Stage[]; columns: Column[] }> = {
  crm: { breakdown: "CRM breakdown", stages: CRM_STAGES, columns: [{ key: "orders", title: "Today's orders" }] },
  accounts: {
    breakdown: "Accounts breakdown by CRM",
    stages: ACCOUNTS_STAGES,
    columns: [
      { key: "invoices", title: "Today's invoices" },
      { key: "invoice_amount", title: "Today's amount", text: rupees },
      { key: "pay_pending", title: "PI payments pending" },
      { key: "pay_amount", title: "PI amount pending", text: rupees },
    ],
  },
}
const pair = (m: Counts, key: string): Pair => [m[`${key}_done`] ?? 0, m[`${key}_target`] ?? 0]

// Same colours as the Lead-To-Order dashboard: share of the target that is done.
const TONES = {
  green: { text: "text-emerald-700", stroke: "stroke-emerald-500" },
  amber: { text: "text-warning-foreground", stroke: "stroke-warning" },
  red: { text: "text-destructive", stroke: "stroke-destructive" },
  none: { text: "text-muted-foreground", stroke: "" },
}
// done can pass the target (work finished ahead of its day): the ring stays full
const shareOf = ([done, target]: Pair) => (target ? Math.min(done / target, 1) : done ? 1 : 0)
const toneOf = (p: Pair) => {
  if (!p[0] && !p[1]) return TONES.none
  const share = shareOf(p)
  return share >= 0.8 ? TONES.green : share >= 0.4 ? TONES.amber : TONES.red
}

const RADIUS = 35
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

const LINK = "rounded-md transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

function TargetRing({ label, counts, href }: { label: string; counts: Pair; href?: string }) {
  const text = counts.join("/")
  const share = shareOf(counts)
  const tone = toneOf(counts)
  const ring = (
    <div className="flex flex-col items-center gap-1">
      <div className="relative h-24 w-24">
        <svg viewBox="0 0 80 80" className="h-full w-full -rotate-90" aria-hidden="true">
          <circle cx="40" cy="40" r={RADIUS} fill="none" strokeWidth="6" className="stroke-secondary" />
          {share > 0 && (
            <circle cx="40" cy="40" r={RADIUS} fill="none" strokeWidth="6" strokeLinecap="round" strokeDasharray={`${share * CIRCUMFERENCE} ${CIRCUMFERENCE}`} className={tone.stroke} />
          )}
        </svg>
        <span
          role="img"
          aria-label={`${label}: ${counts[0]} done out of ${counts[1]}`}
          className={`absolute inset-0 flex items-center justify-center font-bold tabular-nums ${text.length > 6 ? "text-sm" : "text-lg"} ${tone.text}`}
        >
          {text}
        </span>
      </div>
      <p className="text-xs font-medium">{label}</p>
    </div>
  )
  return href ? <Link href={href} title={`Open ${label.toLowerCase()} pending orders`} className={`${LINK} -m-1 justify-self-center p-1`}>{ring}</Link> : ring
}

function PendingCount({ count, href }: { count: number; href?: string }) {
  const cls = "whitespace-nowrap text-xs text-muted-foreground"
  const body = <>Pending <span className="text-sm font-semibold tabular-nums text-foreground">{count}</span></>
  return href ? <Link href={href} title="Open all pending orders" className={`${cls} ${LINK} -mx-1 px-1`}>{body}</Link> : <p className={cls}>{body}</p>
}

function PairText({ counts }: { counts: Pair }) {
  return <span className={`font-medium tabular-nums ${toneOf(counts).text}`}>{counts.join("/")}</span>
}

// One row per CRM; phones and tablets get one block per CRM instead of a table that scrolls sideways.
function CrmBreakdown({ byCrm, view }: { byCrm: Record<string, Counts>; view: View }) {
  const { breakdown, stages, columns } = VIEWS[view]
  const rows = Object.entries(byCrm)
    // a CRM with nothing in this part gets no row of zeros
    .filter(([, m]) => Object.keys(m).some((k) => columns.some((c) => c.key === k) || stages.some((s) => k.startsWith(`${s.key}_`))))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([crm, m]) => ({ crm: crm || "No CRM", m }))
  if (rows.length < 2) return null
  const show = (m: Counts, { key, text = String }: Column) => text(m[key] ?? 0)
  const edge = "border-l border-l-border"
  const head = "border-b border-b-border font-medium text-muted-foreground"
  return (
    <section className="min-w-0 bg-card p-4" aria-labelledby={`${view}-breakdown`}>
      <h2 id={`${view}-breakdown`} className="mb-3 text-sm font-semibold">{breakdown}</h2>
      <div className="divide-y divide-border xl:hidden">
        {rows.map(({ crm, m }) => (
          <div key={crm} className="py-3 first:pt-0 last:pb-0">
            <h3 className="text-sm font-medium">{crm}</h3>
            <p className="mb-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
              {columns.map((c) => <span key={c.key}>{c.title}: {show(m, c)}</span>)}
            </p>
            <table className="w-full table-fixed text-right text-sm">
              <thead className="text-xs text-muted-foreground">
                <tr>
                  <td className="w-1/2" />
                  <th scope="col" className="font-normal">Today</th>
                  <th scope="col" className="font-normal">Overdue</th>
                </tr>
              </thead>
              <tbody>
                {stages.map((s) => (
                  <tr key={s.key}>
                    <th scope="row" className="py-1 text-left font-normal text-muted-foreground">{s.title}</th>
                    <td><PairText counts={pair(m, s.key)} /></td>
                    <td><PairText counts={pair(m, `${s.key}_od`)} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
      <div className="hidden overflow-x-auto xl:block" role="region" aria-label={`${breakdown} table`} tabIndex={0}>
        <table className="w-full whitespace-nowrap text-sm">
          <thead>
            <tr>
              <th scope="col" rowSpan={2} className={`py-2 pr-3 text-left align-bottom ${head}`}>CRM</th>
              {columns.map((c) => <th key={c.key} scope="col" rowSpan={2} className={`whitespace-normal px-2 py-2 text-center align-bottom ${head}`}>{c.title}</th>)}
              {stages.map((s) => <th key={s.key} scope="colgroup" colSpan={2} className={`px-2 pt-2 text-center font-semibold ${edge}`}>{s.title}</th>)}
            </tr>
            <tr className="text-xs">
              {stages.flatMap((s) => [
                <th key={s.key} scope="col" className={`px-2 py-1.5 text-center ${head} ${edge}`}>Today</th>,
                <th key={`${s.key}_od`} scope="col" className={`px-2 py-1.5 text-center ${head}`}>Overdue</th>,
              ])}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map(({ crm, m }) => (
              <tr key={crm} className="hover:bg-secondary/60">
                <th scope="row" className="py-2.5 pr-3 text-left font-medium">{crm}</th>
                {columns.map((c) => <td key={c.key} className="px-2 text-center tabular-nums">{show(m, c)}</td>)}
                {stages.flatMap((s) => [
                  <td key={s.key} className={`px-2 text-center ${edge}`}><PairText counts={pair(m, s.key)} /></td>,
                  <td key={`${s.key}_od`} className="px-2 text-center"><PairText counts={pair(m, `${s.key}_od`)} /></td>,
                ])}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

interface Options { crms: string[]; locations: string[] }

export default function OrderDispatchDashboard() {
  const [data, setData] = useState<{ total: Counts; byCrm: Record<string, Counts> } | null>(null)
  const [options, setOptions] = useState<Options>({ crms: [], locations: [] })
  const [crms, setCrms] = useState<string[]>([])
  const [locations, setLocations] = useState<string[]>([])
  const [views, setViews] = useState<View[]>(["crm"])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const lastRequest = useRef(0)
  const { user } = useAuth()

  // First call sends no filter: the server answers with this login's default selection.
  const load = useCallback(async (sel?: Options, opts?: Options) => {
    // Only the latest request may write: quick filter changes can answer out of order.
    const id = ++lastRequest.current
    setLoading(true)
    setError(null)
    try {
      const qs = new URLSearchParams()
      if (sel && opts) {
        for (const [key, picked, all] of [["crm", sel.crms, opts.crms], ["location", sel.locations, opts.locations]] as const) {
          if (picked.length === all.length) qs.append(key, "*")
          else picked.forEach((v) => qs.append(key, v))
        }
      }
      const res = await fetch(`/api/otp-supabase/dashboard?${qs}`)
      const json = await res.json()
      if (id !== lastRequest.current) return
      if (!json.success) throw new Error(json.error || "Failed to load dashboard")
      setData(json.data)
      setViews(json.views)
      setOptions(json.options)
      setCrms(json.applied.crms ?? json.options.crms)
      setLocations(json.applied.locations ?? json.options.locations)
    } catch (e: any) {
      if (id === lastRequest.current) setError(e.message || "Failed to load dashboard")
    } finally {
      if (id === lastRequest.current) setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const change = (next: Options) => {
    setCrms(next.crms)
    setLocations(next.locations)
    load(next, options)
  }

  // The stage page's pending list with this card's filters; undefined when the login can't open that page.
  const pendingLink = ({ step, tab = "pending" }: Pick<Stage, "step" | "tab">, due?: "today" | "overdue") => {
    if (!(user?.role === "admin" || user?.assignedSteps?.some((s) => s === "all" || s === step))) return undefined
    const qs = new URLSearchParams({ tab, ...(due && { due }) })
    if (crms.length < options.crms.length) crms.forEach((c) => qs.append("crm", c))
    if (locations.length < options.locations.length) locations.forEach((l) => qs.append("location", l))
    return `/${step}?${qs}`
  }

  if (!data && loading) return <MainLayout><LoadingSpinner /></MainLayout>
  if (!data) return <MainLayout><ErrorDisplay error={error || "Failed to load dashboard"} onRetry={() => load()} /></MainLayout>

  const headline = (view: View) => (
    <p className="flex items-baseline gap-2 text-sm">
      <span className="text-2xl font-bold leading-7 tabular-nums">{(view === "crm" ? data.total.orders : data.total.invoices) ?? 0}</span>
      {view === "crm" ? "orders created today" : `invoices made today, ${rupees(data.total.invoice_amount)} in total`}
    </p>
  )

  return (
    <MainLayout flush>
      {/* One surface: the 1px gaps over the border colour draw the dividers, as on the Lead-To-Order dashboard. */}
      <div className="grid grid-cols-1 gap-px border-b border-border bg-border">
        <div className="flex flex-col gap-3 bg-card p-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            {headline(views[0])}
            <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
              Done:
              <span><span className="text-emerald-500" aria-hidden="true">●</span> 80% or more</span>
              <span><span className="text-warning" aria-hidden="true">●</span> 40–79%</span>
              <span><span className="text-destructive" aria-hidden="true">●</span> below 40%</span>
            </p>
          </div>
          <div className="flex items-center gap-2">
            {options.crms.length > 1 && <MultiSelect label="CRMs" options={options.crms} value={crms} onChange={(v) => change({ crms: v, locations })} />}
            <MultiSelect label="Locations" options={options.locations} value={locations} onChange={(v) => change({ crms, locations: v })} disabled={options.locations.length < 2} />
            <Button variant="outline" size="icon" className="h-9 w-9 shrink-0" aria-label="Refresh data" onClick={() => load({ crms, locations }, options)} disabled={loading}>
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin motion-reduce:animate-none" : ""}`} />
            </Button>
          </div>
        </div>

        {error && <p role="alert" className="bg-card px-4 py-3 text-sm text-destructive">Could not refresh ({error}). These are the last loaded numbers.</p>}

        {/* CRM has five cards: 2+2+1, then 3+2, then one row; Accounts four: 2+2, then one row. No row ends in an empty cell. */}
        {views.map((view, n) => (
          <Fragment key={view}>
            {n > 0 && (
              <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 bg-card p-4">
                <h2 className="text-base font-semibold">Accounts</h2>
                {headline(view)}
              </div>
            )}
            <div className={`grid grid-cols-1 gap-px ${view === "crm" ? "sm:grid-cols-6 2xl:grid-cols-5" : "sm:grid-cols-2 xl:grid-cols-4"}`} aria-busy={loading}>
              {VIEWS[view].stages.map((s, i) => (
                <section key={s.key} className={`bg-card p-4 ${view === "crm" ? `2xl:col-span-1 ${i < 3 ? "lg:col-span-2" : "lg:col-span-3"} ${i < 4 ? "sm:col-span-3" : "sm:col-span-6"}` : ""}`} aria-label={s.title}>
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 className="text-sm font-semibold">{s.title}</h2>
                    <PendingCount count={data.total[`${s.key}_pending`] ?? 0} href={pendingLink(s)} />
                  </div>
                  <div className="my-3 grid grid-cols-2">
                    <TargetRing label="Today" counts={pair(data.total, s.key)} href={pendingLink(s, "today")} />
                    <TargetRing label="Overdue" counts={pair(data.total, `${s.key}_od`)} href={pendingLink(s, "overdue")} />
                  </div>
                  <p className="text-center text-xs text-muted-foreground">{s.note}</p>
                </section>
              ))}
              {view === "accounts" && (
                <section className="flex flex-col bg-card p-4" aria-label="PI Payment">
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 className="text-sm font-semibold">PI Payment</h2>
                    <PendingCount count={data.total.pay_pending ?? 0} href={pendingLink({ step: "proforma-invoice", tab: "payment-against-pi" })} />
                  </div>
                  <p className="my-3 flex flex-1 items-center justify-center text-2xl font-bold tabular-nums">{rupees(data.total.pay_amount)}</p>
                  <p className="text-center text-xs text-muted-foreground">Payment awaited against PIs</p>
                </section>
              )}
            </div>
          </Fragment>
        ))}

        {views.map((view) => <CrmBreakdown key={view} byCrm={data.byCrm} view={view} />)}

        {views.includes("crm") && <DelayReportCard />}
      </div>
    </MainLayout>
  )
}
