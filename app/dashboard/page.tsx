"use client"

import { useCallback, useEffect, useState } from "react"
import { AlertTriangle, CalendarClock, CalendarDays, CheckCircle2, Flame, History, PencilLine, RefreshCw, Truck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DelayReportCard } from "@/components/dashboard/delay-report-card"
import { ErrorDisplay } from "@/components/dashboard/error-display"
import { LoadingSpinner } from "@/components/dashboard/loading-spinner"
import { MetricCard, type MetricTone } from "@/components/dashboard/metrics-cards"
import { MultiSelect } from "@/components/dashboard/multi-select"
import { MainLayout } from "@/components/layout/main-layout"

const CARDS: { key: string; title: string; subtitle: string; tone: MetricTone; icon: React.ReactNode }[] = [
  { key: "plToday", title: "Total Orders for the day", subtitle: "Pending in Packing List", tone: "info", icon: <CalendarDays className="h-5 w-5" /> },
  { key: "plOverdue", title: "Previous Pending Orders", subtitle: "Still pending in Packing List", tone: "destructive", icon: <AlertTriangle className="h-5 w-5" /> },
  { key: "plTodayMoved", title: "Today's Pending for Invoicing", subtitle: "A wave went to Pre-Invoice today", tone: "success", icon: <CheckCircle2 className="h-5 w-5" /> },
  { key: "movedOverdue", title: "Previous Pending for Invoicing", subtitle: "Late orders cleared today", tone: "lime", icon: <History className="h-5 w-5" /> },
  { key: "pdToday", title: "Today's Pending Dispatch", subtitle: "Pending in Packaging and Dispatch", tone: "info", icon: <Truck className="h-5 w-5" /> },
  { key: "pdOverdue", title: "Previous Pending Dispatch", subtitle: "Still pending in Packaging and Dispatch", tone: "destructive", icon: <CalendarClock className="h-5 w-5" /> },
  { key: "editRequests", title: "Pending Update Requests", subtitle: "Not yet applied in PL History", tone: "warning", icon: <PencilLine className="h-5 w-5" /> },
  { key: "plHighPriority", title: "Urgent Orders for the day", subtitle: "Still pending in Packing List", tone: "brand", icon: <Flame className="h-5 w-5" /> },
]

interface Options { crms: string[]; locations: string[] }

export default function OrderDispatchDashboard() {
  const [counts, setCounts] = useState<Record<string, number> | null>(null)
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
      setCounts(json.data)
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

  if (!counts && loading) return <MainLayout><LoadingSpinner /></MainLayout>
  if (!counts) return <MainLayout><ErrorDisplay error={error || "Failed to load dashboard"} onRetry={() => load()} /></MainLayout>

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

          <div className={`grid gap-4 sm:grid-cols-2 lg:grid-cols-4 transition-opacity ${loading ? "opacity-60" : ""}`}>
            {CARDS.map(({ key, ...c }) => (
              <MetricCard key={key} {...c} value={counts[key] ?? 0} />
            ))}
          </div>

          <DelayReportCard />
        </div>
      </div>
    </MainLayout>
  )
}
