"use client"

import { useCallback, useEffect, useState } from "react"
import { RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DelayReportCard } from "@/components/dashboard/delay-report-card"
import { ErrorDisplay } from "@/components/dashboard/error-display"
import { LoadingSpinner } from "@/components/dashboard/loading-spinner"
import { MetricCard, type MetricTone } from "@/components/dashboard/metrics-cards"
import { MultiSelect } from "@/components/dashboard/multi-select"
import { MainLayout } from "@/components/layout/main-layout"

// done / target per card (done may exceed target: it counts everything finished today). `done` only = plain count.
type Counts = Record<string, number>
const CARDS: { title: string; subtitle: string; tone: MetricTone; done: string; target?: string }[] = [
  { title: "Today's Orders", subtitle: "Orders created today", tone: "brand", done: "orders" },
  { title: "Order Acceptable", subtitle: "Accepted today / planned today", tone: "info", done: "accept_done", target: "accept_target" },
  { title: "Indent Generation", subtitle: "Indents raised today / due today", tone: "warning", done: "indent_done", target: "indent_target" },
  { title: "Material Receiving", subtitle: "Received today / due today", tone: "lime", done: "recv_done", target: "recv_target" },
  { title: "Orders Delivered", subtitle: "Delivery reports filed today / due today", tone: "success", done: "deliv_done", target: "deliv_target" },
]

// Progress ring in the card's icon slot; full at done >= target.
function Ring({ done, target }: { done: number; target: number }) {
  const r = 16, c = 2 * Math.PI * r, p = target > 0 ? Math.min(done / target, 1) : done > 0 ? 1 : 0
  return (
    <svg viewBox="0 0 40 40" className="h-10 w-10 -rotate-90" aria-hidden="true">
      <circle cx="20" cy="20" r={r} fill="none" strokeWidth="4" className="stroke-muted" />
      <circle cx="20" cy="20" r={r} fill="none" strokeWidth="4" strokeLinecap="round" className="stroke-current" strokeDasharray={c} strokeDashoffset={c * (1 - p)} />
    </svg>
  )
}

interface Options { crms: string[]; locations: string[] }

export default function OrderDispatchDashboard() {
  const [data, setData] = useState<{ total: Counts; byCrm: Record<string, Counts> } | null>(null)
  const [options, setOptions] = useState<Options>({ crms: [], locations: [] })
  const [crms, setCrms] = useState<string[]>([])
  const [locations, setLocations] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // First call sends no filter: the server answers with this login's default selection.
  const load = useCallback(async (sel?: { crms: string[]; locations: string[] }, opts?: Options) => {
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
      if (!json.success) throw new Error(json.error || "Failed to load dashboard")
      setData(json.data)
      setOptions(json.options)
      setCrms(json.applied.crms ?? json.options.crms)
      setLocations(json.applied.locations ?? json.options.locations)
    } catch (e: any) {
      setError(e.message || "Failed to load dashboard")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const change = (next: { crms: string[]; locations: string[] }) => {
    setCrms(next.crms)
    setLocations(next.locations)
    load(next, options)
  }

  if (!data && loading) return <MainLayout><LoadingSpinner /></MainLayout>
  if (!data) return <MainLayout><ErrorDisplay error={error || "Failed to load dashboard"} onRetry={() => load()} /></MainLayout>

  return (
    <MainLayout>
      <div className="bg-background">
        <div className="max-w-7xl mx-auto space-y-6">
          <div className="flex flex-wrap items-center gap-2">
            <MultiSelect label="CRMs" options={options.crms} value={crms} onChange={(v) => change({ crms: v, locations })} />
            <MultiSelect label="Locations" options={options.locations} value={locations} onChange={(v) => change({ crms, locations: v })} disabled={options.locations.length < 2} />
            <Button variant="outline" size="icon" className="h-9 w-9" aria-label="Refresh data" onClick={() => load({ crms, locations }, options)} disabled={loading}>
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            </Button>
            {error && <span className="text-sm text-destructive">{error}</span>}
          </div>

          <div className={`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 transition-opacity ${loading ? "opacity-60" : ""}`}>
            {CARDS.map(({ done, target, ...c }) => {
              const x = data.total[done] ?? 0, y = target ? data.total[target] ?? 0 : 0
              return <MetricCard key={done} {...c} value={target ? `${x}/${y}` : x} icon={target ? <Ring done={x} target={y} /> : undefined} />
            })}
          </div>

          {Object.keys(data.byCrm).length > 1 && (
            <div className={`overflow-x-auto rounded-lg border border-border bg-card transition-opacity ${loading ? "opacity-60" : ""}`}>
              <table className="w-full text-sm tabular-nums">
                <thead className="text-left text-muted-foreground">
                  <tr><th className="p-3 font-medium">CRM</th>{CARDS.map((c) => <th key={c.done} className="p-3 font-medium">{c.title}</th>)}</tr>
                </thead>
                <tbody>
                  {Object.entries(data.byCrm).sort(([a], [b]) => a.localeCompare(b)).map(([crm, m]) => (
                    <tr key={crm} className="border-t border-border">
                      <td className="p-3 font-medium">{crm || "No CRM"}</td>
                      {CARDS.map((c) => <td key={c.done} className="p-3">{c.target ? `${m[c.done] ?? 0}/${m[c.target] ?? 0}` : m[c.done] ?? 0}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <DelayReportCard />
        </div>
      </div>
    </MainLayout>
  )
}
