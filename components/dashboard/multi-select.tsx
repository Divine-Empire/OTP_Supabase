"use client"

import { ChevronDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"

// Checkbox dropdown with "Select all"; at least one option always stays selected.
export function MultiSelect({ label, options, value, onChange, disabled, inDialog }: {
  label: string
  options: string[]
  value: string[]
  onChange: (v: string[]) => void
  disabled?: boolean
  inDialog?: boolean // full width; modal, or the list can't be wheel-scrolled inside a dialog
}) {
  const all = value.length === options.length
  const toggle = (o: string) => {
    const next = value.includes(o) ? value.filter((x) => x !== o) : [...value, o]
    if (next.length) onChange(options.filter((x) => next.includes(x)))
  }
  return (
    <Popover modal={inDialog}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className={`h-9 min-w-0 justify-between gap-2 ${inDialog ? "w-full" : "flex-1 sm:w-44 sm:flex-none"}`} disabled={disabled}>
          <span className="truncate">{all ? `All ${label}` : value.length === 1 ? value[0] : `${value.length} ${label}`}</span>
          <ChevronDown className="h-4 w-4 shrink-0 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 max-h-80 overflow-y-auto p-1">
        <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm font-medium hover:bg-muted">
          <Checkbox checked={all} onCheckedChange={() => onChange(all ? options.slice(0, 1) : options)} />
          Select all
        </label>
        {options.map((o) => (
          <label key={o} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted">
            <Checkbox checked={value.includes(o)} onCheckedChange={() => toggle(o)} />
            <span className="truncate">{o}</span>
          </label>
        ))}
      </PopoverContent>
    </Popover>
  )
}
