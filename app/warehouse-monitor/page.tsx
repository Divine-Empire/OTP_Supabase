"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Check, Copy, Flame, Maximize2, Moon, RefreshCw, Sun } from "lucide-react"
import { MainLayout } from "@/components/layout/main-layout"
import { useAuth } from "@/components/auth-provider"
import { filterByAccess } from "@/lib/access"
import { mapCheckInventoryRowToUI, mapMakeInvoicePendingRowToUI, mapPackagingTransportPendingRowToUI } from "@/lib/otp-utils"

// Wall display for the warehouse: every pending Packing List / Make Invoice / Packaging & Dispatch row in
// one list. Urgent first (red), then Planned date ascending. Read-only.
//
// Refresh: a 1-row version counter (otp_monitor_version) is checked every CHECK_MS, only between 9 AM and
// 7 PM IST and only while the tab is visible; the three lists are re-fetched only when it moved (plus once
// at the first check each day, and on the Refresh button).

const CHECK_MS = 5 * 60_000

type StageKey = "pl" | "mi" | "pk"
const STAGES: Record<StageKey, { label: string; dark: string; light: string }> = {
  pl: { label: "Packing List", dark: "#38bdf8", light: "#0284c7" },
  mi: { label: "Make Invoice", dark: "#fbbf24", light: "#b45309" },
  pk: { label: "Packaging & Dispatch", dark: "#34d399", light: "#047857" },
}
// Class sets per theme; light is the default.
const THEMES = {
  light: { page: "bg-white text-slate-900", line: "border-slate-200", faint: "border-slate-100", muted: "text-slate-500", soft: "text-slate-600", strong: "text-slate-900", btn: "border-slate-300 text-slate-700 hover:bg-slate-100", urgent: "bg-red-100", zebra: "odd:bg-slate-50/60", hover: "hover:bg-slate-100/70", late: "text-red-600" },
  dark: { page: "bg-[#101418] text-slate-100", line: "border-white/10", faint: "border-white/5", muted: "text-slate-500", soft: "text-slate-300", strong: "text-white", btn: "border-white/15 text-slate-200 hover:bg-white/10", urgent: "bg-red-900/50", zebra: "odd:bg-white/[0.02]", hover: "hover:bg-white/[0.06]", late: "text-red-400" },
}

interface MonitorRow {
  key: string
  stage: StageKey
  sub: string
  orderNo: string
  quotationNo: string
  companyName: string
  crmName: string
  orderLocation: string
  items: number
  mode: string
  urgent: boolean
  planned: number // ms; Infinity = no planned date, sorts last
}

const ist = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "numeric", hourCycle: "h23", day: "2-digit", month: "2-digit", year: "numeric" }).formatToParts(d).map((x) => [x.type, x.value]))
  return { hour: Number(p.hour), day: `${p.year}-${p.month}-${p.day}` }
}
const inWindow = () => ist().hour >= 9 && ist().hour < 19

const ms = (v: any) => (v ? new Date(v).getTime() : Infinity)
const fmt = (t: number) => (Number.isFinite(t) ? new Date(t).toLocaleString("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }) : "—")
const late = (t: number, now: number) => {
  if (!Number.isFinite(t)) return { text: "", over: false }
  const m = Math.round(Math.abs(now - t) / 60000)
  const txt = m >= 1440 ? `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h` : m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`
  return now > t ? { text: `${txt} late`, over: true } : { text: `in ${txt}`, over: false }
}

const GRID = "grid grid-cols-[1.5rem_minmax(11rem,1.4fr)_minmax(9rem,1.1fr)_minmax(10rem,2fr)_minmax(7rem,1fr)_4.5rem_minmax(9rem,1fr)_minmax(7rem,.9fr)] items-center gap-x-4"

export default function WarehouseMonitorPage() {
  const { user } = useAuth()
  const [rows, setRows] = useState<MonitorRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loadedAt, setLoadedAt] = useState<Date | null>(null)
  const [now, setNow] = useState(Date.now())
  const [copied, setCopied] = useState("")
  const versionRef = useRef<number | null>(null)
  const loadedDayRef = useRef("")
  const [dark, setDark] = useState(false)
  const [open, setOpen] = useState<Set<string>>(new Set())
  useEffect(() => { setDark(localStorage.getItem("monitorTheme") === "dark") }, [])
  const toggleTheme = () => setDark((d) => { localStorage.setItem("monitorTheme", d ? "light" : "dark"); return !d })
  const toggleRow = (k: string) => setOpen((o) => { const n = new Set(o); n.has(k) ? n.delete(k) : n.add(k); return n })
  const T = THEMES[dark ? "dark" : "light"]

  const load = useCallback(async () => {
    setError(null)
    try {
      const [pl, mi, pk, v] = await Promise.all([
        fetch("/api/otp-supabase/packing-list?status=pending", { cache: "no-store" }).then((r) => r.json()),
        fetch("/api/otp-supabase/make-invoice?status=pending", { cache: "no-store" }).then((r) => r.json()),
        fetch("/api/otp-supabase/packaging-transport?status=pending", { cache: "no-store" }).then((r) => r.json()),
        fetch("/api/otp-supabase/monitor-version", { cache: "no-store" }).then((r) => r.json()),
      ])
      if (!pl.success || !mi.success || !pk.success) throw new Error(pl.error || mi.error || pk.error || "Load failed")
      const base = (u: any) => ({ orderNo: u.orderNo, quotationNo: u.quotationNo, companyName: u.companyName, crmName: u.crmName, orderLocation: u.orderLocation, urgent: u.priority === "urgent" })
      const out: MonitorRow[] = [
        ...(pl.data as any[]).map((raw) => ({ raw, u: mapCheckInventoryRowToUI(raw) })).filter(({ u }) => !u.isHold).map(({ raw, u }, i) => ({
          ...base(u), key: `pl-${u.orderId}-${raw.scanType}-${i}`, stage: "pl" as const,
          sub: raw.scanType === "repeat" ? "Partial" : raw.scanType === "updated" ? "Updated" : "New",
          items: (u.rawItems || raw.order?.items || []).length, mode: "", planned: ms(raw.acceptance?.check_inventory_planned),
        })),
        ...(mi.data as any[]).map((raw) => ({ raw, u: mapMakeInvoicePendingRowToUI(raw) })).map(({ raw, u }) => ({
          ...base(u), key: `mi-${raw.id}`, stage: "mi" as const, sub: "", items: (u.rawItems || []).length, mode: u.transportMode || "", planned: ms(raw.make_invoice_planned),
        })),
        ...(pk.data as any[]).map((raw) => ({ raw, u: mapPackagingTransportPendingRowToUI(raw) })).map(({ raw, u }) => ({
          ...base(u), key: `pk-${u.queueId}`, stage: "pk" as const, sub: u.isDraft ? "Dispatch" : "Packaging", items: (u.rawItems || []).length, mode: u.transportMode || "",
          planned: ms(u.isDraft ? raw.makeInvoice?.packaging_transport_planned : raw.packaging_transport_planned),
        })),
      ]
      setRows(out)
      versionRef.current = v.success ? v.version : null
      loadedDayRef.current = ist().day
      setLoadedAt(new Date())
    } catch (e: any) {
      setError(e.message || "Load failed")
    } finally {
      setLoading(false)
    }
  }, [])

  // First load anywhere (even outside the window), then the version check.
  useEffect(() => { load() }, [load])
  useEffect(() => {
    const check = async () => {
      if (document.hidden || !inWindow()) return
      try {
        const v = await fetch("/api/otp-supabase/monitor-version", { cache: "no-store" }).then((r) => r.json())
        if (v.success && (v.version !== versionRef.current || loadedDayRef.current !== ist().day)) load()
      } catch { /* next tick retries */ }
    }
    const id = setInterval(check, CHECK_MS)
    document.addEventListener("visibilitychange", check)
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", check) }
  }, [load])
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(id) }, [])

  const visible = useMemo(
    () => [...filterByAccess(rows, user)].sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.planned - b.planned),
    [rows, user]
  )
  const counts = useMemo(() => {
    const c = { pl: 0, mi: 0, pk: 0, urgent: 0 }
    visible.forEach((r) => { c[r.stage]++; if (r.urgent) c.urgent++ })
    return c
  }, [visible])

  const copy = (q: string) => navigator.clipboard?.writeText(q).then(() => { setCopied(q); setTimeout(() => setCopied(""), 1500) })

  const col = (k: StageKey) => STAGES[k][dark ? "dark" : "light"]
  const btn = `rounded-md border ${T.btn}`

  return (
    <MainLayout fitViewport flush>
      <div className={`flex min-h-0 flex-1 flex-col ${T.page}`}>
        <header className={`flex flex-wrap items-center gap-x-6 gap-y-3 border-b px-5 py-3 ${T.line}`}>
          <div className="flex flex-wrap items-center gap-2">
            {(Object.keys(STAGES) as StageKey[]).map((k) => (
              <span key={k} className="flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium" style={{ background: `${col(k)}1f`, color: col(k) }}>
                <span className="h-2.5 w-2.5 rounded-full" style={{ background: col(k) }} />
                {STAGES[k].label}
                <b className={`text-xl tabular-nums ${T.strong}`}>{counts[k]}</b>
              </span>
            ))}
            <span className="flex items-center gap-2 rounded-md bg-red-600 px-3 py-1.5 text-sm font-semibold text-white">
              <Flame className="h-4 w-4" /> Urgent <b className="text-xl tabular-nums">{counts.urgent}</b>
            </span>
          </div>
          <div className={`ml-auto flex items-center gap-3 text-sm ${T.muted}`}>
            <span aria-live="polite">
              {error ? <span className={T.late}>{error}</span> : loadedAt ? `Updated ${loadedAt.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })}` : "Loading…"}
              {!inWindow() && " · auto-refresh paused (9 AM–7 PM IST)"}
            </span>
            <button onClick={() => { setLoading(true); load() }} className={`flex items-center gap-1.5 px-3 py-1.5 ${btn}`}>
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh
            </button>
            <button onClick={() => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()} aria-label="Toggle full screen" className={`p-1.5 ${btn}`}>
              <Maximize2 className="h-4 w-4" />
            </button>
            <button onClick={toggleTheme} aria-label={dark ? "Switch to light theme" : "Switch to dark theme"} className={`p-1.5 ${btn}`}>
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </header>

        <div className={`${GRID} border-b px-5 py-2 text-xs font-medium uppercase tracking-wide ${T.line} ${T.muted}`}>
          <span /><span>Stage</span><span>Order</span><span>Company</span><span>CRM</span><span className="text-right">Items</span><span>Planned</span><span>Dispatch</span>
        </div>

        <div className="flex-1 overflow-y-auto">
          {visible.length === 0 && !loading && <p className={`p-10 text-center text-lg ${T.muted}`}>Nothing pending in these three stages.</p>}
          {visible.map((r) => {
            const c = col(r.stage)
            const l = late(r.planned, now)
            const x = open.has(r.key)
            // Collapsed: one line with ellipsis. Expanded: every column wraps to its full text.
            const wrap = x ? "break-words" : "truncate"
            return (
              <div key={r.key} onClick={() => toggleRow(r.key)} aria-expanded={x} className={`${GRID} cursor-pointer items-start border-b border-l-[6px] px-5 py-3 text-lg ${T.faint} ${r.urgent ? T.urgent : ""} ${T.hover}`} style={{ borderLeftColor: r.urgent ? "#ef4444" : c, ...(r.urgent ? {} : { backgroundColor: `${c}${dark ? "26" : "1f"}` }) }}>
                <span>{r.urgent && <Flame className="h-5 w-5 text-red-500" aria-label="Urgent" />}</span>
                <span className="min-w-0 leading-tight">
                  <span className={`block font-semibold ${wrap}`} style={{ color: c }}>{STAGES[r.stage].label}</span>
                  {r.sub && <span className={`block text-sm ${T.muted}`}>{r.sub}</span>}
                </span>
                <span className="min-w-0 leading-tight">
                  <span className={`block font-semibold tabular-nums ${T.strong}`}>{r.orderNo}</span>
                  {x && (
                    <button onClick={(e) => { e.stopPropagation(); copy(r.quotationNo) }} title="Copy quotation number" className={`flex max-w-full items-start gap-1 break-all text-left text-sm tabular-nums ${T.muted} hover:underline`}>
                      {r.quotationNo || "—"} {r.quotationNo && (copied === r.quotationNo ? <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" /> : <Copy className="mt-0.5 h-3.5 w-3.5 shrink-0" />)}
                    </button>
                  )}
                </span>
                <span className={`min-w-0 ${wrap}`}>{r.companyName}</span>
                <span className={`min-w-0 ${T.soft} ${wrap}`}>{r.crmName}</span>
                <span className="text-right tabular-nums">{r.items}</span>
                <span className="min-w-0 leading-tight">
                  <span className="block tabular-nums">{fmt(r.planned)}</span>
                  {l.text && <span className={`block text-sm font-medium ${l.over ? T.late : T.muted}`}>{l.text}</span>}
                </span>
                <span className={`min-w-0 ${T.soft} ${wrap}`}>{r.mode}</span>
              </div>
            )
          })}
        </div>
      </div>
    </MainLayout>
  )
}
