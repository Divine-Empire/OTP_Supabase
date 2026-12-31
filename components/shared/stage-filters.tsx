"use client"

import { useCallback, useState, type ReactNode } from "react"
import { Filter } from "lucide-react"
import { MultiSelect } from "@/components/dashboard/multi-select"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { canSeeLocation, type AccessUser } from "@/lib/access"
import { matchesDue, matchesPick, type Due } from "@/lib/deep-link"
import { ORDER_LOCATIONS } from "@/lib/locations"

const DUE_LABELS: Record<Due, string> = { all: "All pending", today: "Today's pending", overdue: "Overdue pending" }
interface Values { due: Due; crms: string[]; locations: string[]; historyCrm: string }

// Filters of a stage page the dashboard cards link to. Pending tabs: due / CRMs / locations by the dashboard's
// own rules ([] = all). History is server-paged and takes one CRM. hasDue = false: a pending tab without planned dates.
export function useStageFilters(user: AccessUser | null | undefined, isHistory: boolean, overdueSince?: string, hasDue = true) {
  const [values, setValues] = useState<Values>({ due: "all", crms: [], locations: [], historyCrm: "all" })
  const { due, crms, locations, historyCrm } = values
  const set = useCallback((patch: Partial<Values>) => setValues((prev) => ({ ...prev, ...patch })), [])
  const matchesPicks = useCallback((row: any) => matchesPick(row.crmName, crms) && matchesPick(row.orderLocation, locations), [crms, locations])
  const matches = useCallback((row: any) => matchesDue(row.plannedAt, due, overdueSince) && matchesPicks(row), [due, overdueSince, matchesPicks])
  const chips: { key: string; label: string; onRemove: () => void }[] = []
  if (isHistory) {
    if (historyCrm !== "all") chips.push({ key: "crm", label: `CRM: ${historyCrm}`, onRemove: () => set({ historyCrm: "all" }) })
  } else {
    if (hasDue && due !== "all") chips.push({ key: "due", label: DUE_LABELS[due], onRemove: () => set({ due: "all" }) })
    if (crms.length) chips.push({ key: "crm", label: `CRM: ${crms.join(", ")}`, onRemove: () => set({ crms: [] }) })
    if (locations.length) chips.push({ key: "location", label: `Location: ${locations.join(", ")}`, onRemove: () => set({ locations: [] }) })
  }
  return {
    ...values,
    set,
    matches,
    matchesPicks,
    hasDue,
    chips,
    clear: () => set(isHistory ? { historyCrm: "all" } : { due: "all", crms: [], locations: [] }),
    isHistory,
    // A CRM login only ever gets its own orders (server rule), so it has no CRM filter; admin and HOD do.
    showCrm: user?.role === "admin" || !user?.crmScope,
    locationOptions: ORDER_LOCATIONS.map((l) => l.label as string).filter((l) => canSeeLocation(l, user)),
  }
}

// "Filters" button and its dialog; a change applies at once. crmNames = CRMs of the loaded rows and the History facet.
// extra = the page's own filters for the open tab: their fields, how many are set, and how to clear them.
export function StageFiltersDialog({ filters: f, crmNames, results, extra }: { filters: ReturnType<typeof useStageFilters>; crmNames: string[]; results: number; extra?: { fields: ReactNode; active: number; clear: () => void } }) {
  if (f.isHistory && !f.showCrm && !extra) return null
  const active = f.chips.length + (extra?.active ?? 0)
  // picked ones stay listed even when they have no row left
  const crmOptions = Array.from(new Set([...crmNames, ...f.crms])).filter(Boolean).sort()
  const label = "text-xs font-medium text-muted-foreground"
  const pick = (options: string[], picked: string[], key: "crms" | "locations", name: string) => (
    <div className="space-y-1.5">
      <p className={label}>{name}</p>
      <MultiSelect inDialog label={name} options={options} value={picked.length ? picked : options} onChange={(v) => f.set({ [key]: v.length === options.length ? [] : v })} disabled={options.length < 2} />
    </div>
  )
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="h-9 gap-1.5 text-xs font-medium border-input bg-card hover:bg-accent">
          <Filter className="h-3.5 w-3.5" />
          Filters
          {active > 0 && <span className="rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">{active}</span>}
        </Button>
      </DialogTrigger>
      <DialogContent className="w-[calc(100%-2rem)] max-w-sm rounded-lg">
        <DialogHeader>
          <DialogTitle>Filters</DialogTitle>
          <DialogDescription>The list updates as you choose.</DialogDescription>
        </DialogHeader>
        {f.isHistory ? f.showCrm && (
          <div className="space-y-1.5">
            <p className={label}>CRM</p>
            <Select value={f.historyCrm} onValueChange={(v) => f.set({ historyCrm: v })}>
              <SelectTrigger className="h-9 text-sm" aria-label="CRM"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All CRMs</SelectItem>
                {crmOptions.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <>
            {f.hasDue && (
              <div className="space-y-1.5">
                <p className={label}>Pending type</p>
                <Select value={f.due} onValueChange={(v) => f.set({ due: v as Due })}>
                  <SelectTrigger className="h-9 text-sm" aria-label="Pending type"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {Object.entries(DUE_LABELS).map(([value, text]) => <SelectItem key={value} value={value}>{text}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            )}
            {f.showCrm && pick(crmOptions, f.crms, "crms", "CRMs")}
            {pick(f.locationOptions, f.locations, "locations", "Locations")}
          </>
        )}
        {extra?.fields}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="outline" size="sm" onClick={() => { f.clear(); extra?.clear() }} disabled={!active}>Clear filters</Button>
          <DialogClose asChild><Button size="sm">Show {results} {results === 1 ? "record" : "records"}</Button></DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  )
}
