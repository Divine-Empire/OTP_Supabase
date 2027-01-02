"use client"

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Check, Copy, Flame, Maximize2, MonitorUp, Moon, PauseCircle, RefreshCw, Sun } from "lucide-react"
import { MainLayout } from "@/components/layout/main-layout"
import { useAuth } from "@/components/auth-provider"
import { filterByAccess } from "@/lib/access"
import { mapCheckInventoryRowToUI } from "@/lib/otp-utils"

// Wall display for the warehouse: pending Packing List rows (urgent first, then Planned asc), then pending
// Packaging & Dispatch rows (Planned asc). Make Invoice and held orders are only counted in the header. Read-only.
//
// display: the tab for an external screen (/warehouse-monitor/display). No sidebar or header, every row shows its
// full details, rows are not clickable, urgent rows stay fixed on top and the rest turns its own pages.
//
// Refresh: a 1-row version counter (otp_monitor_version) is checked every CHECK_MS (DISPLAY_CHECK_MS on the display), only between 9 AM and
// 7 PM IST and only while the tab is visible; the lists are re-fetched only when it moved (plus once
// at the first check each day, and on the Refresh button).

const CHECK_MS = 5 * 60_000
const DISPLAY_CHECK_MS = 60_000
const PAGE_MS = 20_000 // how long the display stays on one screenful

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
  invoiceNo: string
  clientName: string
  clientNo: string
  items: number
  mode: string
  urgent: boolean
  hold?: boolean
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

const FIRST = 25 // rows mounted at once and animated in; the rest are added in background batches
const BATCH = 40

// Count-up: tweens the shown number toward the target (also when the target changes later).
function Count({ n }: { n: number }) {
  const [v, setV] = useState(0)
  const cur = useRef(0)
  useEffect(() => {
    const from = cur.current, t0 = performance.now()
    let id = requestAnimationFrame(function tick(t) {
      const k = Math.min(1, (t - t0) / 800)
      cur.current = Math.round(from + (n - from) * (1 - (1 - k) ** 3))
      setV(cur.current)
      if (k < 1) id = requestAnimationFrame(tick)
    })
    return () => cancelAnimationFrame(id)
  }, [n])
  return <>{v}</>
}

const GRID = "grid grid-cols-[1.5rem_minmax(11rem,1.4fr)_minmax(9rem,1.1fr)_minmax(10rem,2fr)_minmax(7rem,1fr)_4.5rem_minmax(9rem,1fr)_minmax(7rem,.9fr)] items-center gap-x-4"
// The display carries the quotation / invoice numbers and the full company name, and only a first name for the CRM.
const DISPLAY_GRID = "grid grid-cols-[1.5rem_minmax(11rem,1.2fr)_minmax(12rem,1.3fr)_minmax(12rem,2.2fr)_minmax(6rem,.6fr)_4rem_minmax(9rem,.9fr)_minmax(7rem,.9fr)] items-center gap-x-4"

// One list row. memo: a batch of newly mounted rows (or a toggle on another row) does not re-render the rest.
// `min` = the clock rounded to the minute, so the "late" text refreshes without re-rendering on every tick.
const Row = memo(function Row({ r, i, x, display, dark, copied, min, onToggle, onCopy }: { r: MonitorRow; i: number; x: boolean; display: boolean; dark: boolean; copied: boolean; min: number; onToggle: (k: string) => void; onCopy: (q: string) => void }) {
  const T = THEMES[dark ? "dark" : "light"]
  const c = STAGES[r.stage][dark ? "dark" : "light"]
  const l = late(r.planned, min)
  // Collapsed: one line with ellipsis. Expanded: every column wraps to its full text.
  const wrap = x ? "break-words" : "truncate"
  return (
  <div data-row {...(display ? {} : { onClick: () => onToggle(r.key), "aria-expanded": x })} className={`${display ? DISPLAY_GRID : `${GRID} cursor-pointer ${T.hover}`} items-start border-b border-l-[6px] px-5 py-3 text-lg ${T.faint} ${r.urgent ? T.urgent : ""}`} style={{ ...(display ? {} : { contentVisibility: "auto", containIntrinsicSize: "auto 84px" }), ...(i < FIRST ? { animation: "mrow .35s ease-out both", animationDelay: `${i * 35}ms` } : {}), borderLeftColor: r.urgent ? "#ef4444" : c, ...(r.urgent ? {} : { backgroundColor: `${c}${dark ? "26" : "1f"}` }) }}>
    <span>{r.urgent && <Flame className="h-5 w-5 text-red-500" aria-label="Urgent" />}</span>
    <span className="min-w-0 leading-tight">
      <span className={`block font-semibold ${wrap}`} style={{ color: c }}>{STAGES[r.stage].label}</span>
      {r.sub && <span className={`block text-sm ${T.muted}`}>{r.sub}</span>}
      {x && r.invoiceNo && <span className={`block break-all text-sm tabular-nums ${T.muted}`}>{r.invoiceNo}</span>}
    </span>
    <span className="min-w-0 leading-tight">
      <span className={`block font-semibold tabular-nums ${T.strong}`}>{r.orderNo}</span>
      {display && <span className={`block break-all text-sm tabular-nums ${T.muted}`}>{r.quotationNo || "—"}</span>}
      {x && !display && (
        <button onClick={(e) => { e.stopPropagation(); onCopy(r.quotationNo) }} title="Copy quotation number" className={`flex max-w-full items-start gap-1 break-all text-left text-sm tabular-nums ${T.muted} hover:underline`}>
          {r.quotationNo || "—"} {r.quotationNo && (copied ? <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" /> : <Copy className="mt-0.5 h-3.5 w-3.5 shrink-0" />)}
        </button>
      )}
    </span>
    <span className="min-w-0 leading-tight">
      <span className={`block ${wrap} ${display ? "text-base" : ""}`}>{r.companyName}</span>
      {display && r.clientName && <span className={`block break-words text-sm ${T.muted}`}>{r.clientName}</span>}
      {x && !display && (r.clientName || r.clientNo) && <span className={`block break-words text-sm ${T.muted}`}>{[r.clientName, r.clientNo].filter(Boolean).join(" · ")}</span>}
    </span>
    <span className={`min-w-0 ${T.soft} ${wrap}`}>{display ? r.crmName?.trim().split(/\s+/)[0] : r.crmName}</span>
    <span className="text-right tabular-nums">{r.items}</span>
    <span className="min-w-0 leading-tight">
      <span className="block tabular-nums">{fmt(r.planned)}</span>
      {l.text && <span className={`block text-sm font-medium ${l.over ? T.late : T.muted}`}>{l.text}</span>}
    </span>
    <span className={`min-w-0 ${T.soft} ${wrap}`}>{r.mode}</span>
  </div>
  )
})

export function WarehouseMonitor({ display = false }: { display?: boolean }) {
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
  const [shown, setShown] = useState(FIRST)
  const [open, setOpen] = useState<Set<string>>(new Set())
  useEffect(() => { setDark(localStorage.getItem("monitorTheme") === "dark") }, [])
  const toggleTheme = () => setDark((d) => { localStorage.setItem("monitorTheme", d ? "light" : "dark"); return !d })
  const toggleRow = useCallback((k: string) => setOpen((o) => { const n = new Set(o); n.has(k) ? n.delete(k) : n.add(k); return n }), [])
  const T = THEMES[dark ? "dark" : "light"]

  const load = useCallback(async () => {
    setError(null)
    try {
      // Packing List has its own heavy pending logic; Make Invoice + Packaging come from one slim feed (/monitor).
      const [pl, m] = await Promise.all([
        fetch("/api/otp-supabase/packing-list?status=pending", { cache: "no-store" }).then((r) => r.json()),
        fetch("/api/otp-supabase/monitor", { cache: "no-store" }).then((r) => r.json()),
      ])
      if (!pl.success || !m.success) throw new Error(pl.error || m.error || "Load failed")
      const slim = (stage: StageKey) => (x: any): MonitorRow => ({
        key: `${stage}-${x.id}`, stage, sub: x.sub || "", orderNo: x.orderNo, quotationNo: x.quotationNo, companyName: x.companyName, crmName: x.crmName,
        orderLocation: x.orderLocation, urgent: x.urgent, invoiceNo: x.invoiceNo || "", clientName: x.contactPerson || "", clientNo: x.phone || "",
        items: x.items, mode: x.mode || "", planned: ms(x.planned),
      })
      const out: MonitorRow[] = [
        ...(pl.data as any[]).map((raw) => ({ raw, u: mapCheckInventoryRowToUI(raw) })).map(({ raw, u }, i) => ({
          key: `pl-${u.orderId}-${raw.scanType}-${i}`, stage: "pl" as const, orderNo: u.orderNo, quotationNo: u.quotationNo, companyName: u.companyName, crmName: u.crmName,
          orderLocation: u.orderLocation, urgent: u.priority === "urgent", invoiceNo: "", clientName: u.contactPersonName || "", clientNo: u.contactNumber || "",
          sub: u.status, hold: u.isHold,
          items: (u.rawItems || raw.order?.items || []).length, mode: "", planned: ms(raw.acceptance?.check_inventory_planned),
        })),
        ...(m.mi as any[]).map(slim("mi")),
        ...(m.pk as any[]).map(slim("pk")),
      ]
      setRows(out)
      versionRef.current = m.version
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
    const id = setInterval(check, display ? DISPLAY_CHECK_MS : CHECK_MS)
    document.addEventListener("visibilitychange", check)
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", check) }
  }, [load, display])
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(id) }, [])

  const filtered = useMemo(() => filterByAccess(rows, user), [rows, user])
  const visible = useMemo(
    // Packing List first (its urgent rows on top), then Packaging & Dispatch; Planned ascending inside each group.
    () => filtered.filter((r) => r.stage !== "mi" && !r.hold).sort((a, b) => (a.stage === "pl" ? 0 : 1) - (b.stage === "pl" ? 0 : 1) || (a.stage === "pl" ? Number(b.urgent) - Number(a.urgent) : 0) || a.planned - b.planned),
    [filtered]
  )
  const counts = useMemo(() => {
    const c = { pl: 0, mi: 0, pk: 0, urgent: 0, hold: 0 }
    filtered.forEach((r) => { if (r.hold) { c.hold++; return } c[r.stage]++; if (r.urgent && r.stage !== "mi") c.urgent++ })
    return c
  }, [filtered])

  // Progressive render: the rest of the list mounts a batch per frame so the first screen paints at once.
  useEffect(() => {
    if (shown >= visible.length) return
    const id = requestAnimationFrame(() => setShown((s) => s + BATCH))
    return () => cancelAnimationFrame(id)
  }, [shown, visible.length])

  // Display: every PAGE_MS the list slides out to the left and comes back from the right at the first row that did not fit, so no row is skipped or stays cut; after the last, start again.
  // The fixed urgent block does the same, but only when it is too tall to show all its rows.
  const listRef = useRef<HTMLDivElement>(null)
  const urgentRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!display) return
    const turn = async (el: HTMLDivElement | null) => {
      if (!el || el.scrollHeight <= el.clientHeight + 2) return
      const move = !matchMedia("(prefers-reduced-motion: reduce)").matches
      if (move) await el.animate({ opacity: [1, 0], transform: ["none", "translateX(-5rem)"] }, { duration: 300, easing: "ease-in" }).finished
      if (move) el.animate({ opacity: [0, 1], transform: ["translateX(5rem)", "none"] }, { duration: 500, easing: "ease-out" })
      const bottom = el.scrollTop + el.clientHeight
      if (bottom >= el.scrollHeight - 2) return el.scrollTo({ top: 0 })
      const next = Array.from(el.querySelectorAll<HTMLElement>("[data-row]")).find((n) => n.offsetTop + n.offsetHeight > bottom + 1)?.offsetTop ?? 0
      el.scrollTo({ top: next > el.scrollTop ? next : bottom })
    }
    const id = setInterval(() => { turn(urgentRef.current); turn(listRef.current) }, PAGE_MS)
    return () => clearInterval(id)
  }, [display])
  // Another user signed in (or out) in this browser: the display follows that login's access.
  useEffect(() => {
    if (!display) return
    const follow = (e: StorageEvent) => { if (e.key === "otp-user") location.reload() }
    window.addEventListener("storage", follow)
    return () => window.removeEventListener("storage", follow)
  }, [display])

  const copy = useCallback((q: string) => navigator.clipboard?.writeText(q).then(() => { setCopied(q); setTimeout(() => setCopied(""), 1500) }), [])
  const min = Math.floor(now / 60000) * 60000

  const col = (k: StageKey) => STAGES[k][dark ? "dark" : "light"]
  const btn = `rounded-md border ${T.btn}`
  const mounted = visible.slice(0, shown)
  const pinned = display ? mounted.filter((r) => r.urgent) : []
  const row = (r: MonitorRow, i: number) => (
    <Row key={r.key} r={r} i={i} x={display || open.has(r.key)} display={display} dark={dark} copied={!!r.quotationNo && copied === r.quotationNo} min={min} onToggle={toggleRow} onCopy={copy} />
  )

  return (
    <MainLayout fitViewport flush bare={display}>
      <style>{`@keyframes mrow{from{opacity:0;transform:translateY(-10px)}to{opacity:1;transform:none}}@media (prefers-reduced-motion:reduce){[style*="mrow"]{animation:none!important}}`}</style>
      <div className={`flex min-h-0 flex-1 flex-col ${T.page}`}>
        <header className={`flex flex-wrap items-center gap-x-6 gap-y-3 border-b px-5 py-3 ${T.line}`}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex items-center gap-2 rounded-md bg-red-600 px-3 py-1.5 text-sm font-semibold text-white">
              <Flame className="h-4 w-4" /> Urgent <b className="text-xl tabular-nums"><Count n={counts.urgent} /></b>
            </span>
            {(Object.keys(STAGES) as StageKey[]).map((k) => (
              <span key={k} className="flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium" style={{ background: `${col(k)}1f`, color: col(k) }}>
                <span className="h-2.5 w-2.5 rounded-full" style={{ background: col(k) }} />
                {STAGES[k].label}
                <b className={`text-xl tabular-nums ${T.strong}`}><Count n={counts[k]} /></b>
              </span>
            ))}
            <span className="flex items-center gap-2 rounded-md bg-slate-500/15 px-3 py-1.5 text-sm font-medium">
              <PauseCircle className="h-4 w-4" /> Hold Orders <b className={`text-xl tabular-nums ${T.strong}`}><Count n={counts.hold} /></b>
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
            {display ? (
              <button onClick={() => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()} title="Full screen" aria-label="Toggle full screen" className={`p-1.5 ${btn}`}>
                <Maximize2 className="h-4 w-4" />
              </button>
            ) : (
              <a href="/warehouse-monitor/display" target="_blank" rel="noopener" title="Open the monitor in a new tab" aria-label="Open the monitor in a new tab" className={`p-1.5 ${btn}`}>
                <MonitorUp className="h-4 w-4" />
              </a>
            )}
            <button onClick={toggleTheme} aria-label={dark ? "Switch to light theme" : "Switch to dark theme"} className={`p-1.5 ${btn}`}>
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </header>

        <div className={`${display ? DISPLAY_GRID : GRID} border-b border-l-[6px] border-l-transparent px-5 py-2 text-xs font-medium uppercase tracking-wide ${T.line} ${T.muted}`}>
          <span /><span>Stage</span><span>Order</span><span>Company</span><span>CRM</span><span className="text-right">Items</span><span>Planned</span><span>Dispatch</span>
        </div>

        {pinned.length > 0 && <div ref={urgentRef} className="relative max-h-[45vh] shrink-0 overflow-y-auto border-b-4 border-red-500 [scrollbar-width:none]">{pinned.map(row)}</div>}
        <div ref={listRef} className={`relative flex-1 overflow-y-auto ${display ? "[scrollbar-width:none]" : ""}`}>
          {visible.length === 0 && !loading && <p className={`p-10 text-center text-lg ${T.muted}`}>Nothing pending in these stages.</p>}
          {loading && rows.length === 0 && Array.from({ length: 8 }, (_, i) => <div key={i} className={`h-[72px] animate-pulse border-b ${T.faint} ${T.line}`} style={{ opacity: 1 - i * 0.1 }} />)}
          {(display ? mounted.filter((r) => !r.urgent) : mounted).map(row)}
        </div>
      </div>
    </MainLayout>
  )
}
