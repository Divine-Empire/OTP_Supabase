"use client"

import { useEffect, useState } from "react"

type Column = { key: string; label: string }

// Column Visibility of a stage page: which columns each tab shows, remembered per user and tab under the
// same localStorage key the other stages use (hooks/use-stage-list.ts). Returns the ColumnSelector's props.
export function useColumnPrefs(stage: string, tabs: Record<string, Column[]>, tab: string, defaultHidden: Set<string>, uid?: string) {
  const [saved, setSaved] = useState<Record<string, Record<string, boolean>>>({})
  const key = (t: string) => `otp_cols_${uid || "guest"}_${stage}_${t}`

  useEffect(() => {
    if (!uid) return
    const next: typeof saved = {}
    for (const t of Object.keys(tabs)) {
      try { next[t] = JSON.parse(localStorage.getItem(key(t)) || "{}") || {} } catch {}
    }
    setSaved(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid])

  const options = tabs[tab]
  const visible: Record<string, boolean> = Object.fromEntries(options.map((c) => [c.key, saved[tab]?.[c.key] ?? !defaultHidden.has(c.key)]))
  const save = (next: Record<string, boolean>) => {
    setSaved((prev) => ({ ...prev, [tab]: next }))
    localStorage.setItem(key(tab), JSON.stringify(next))
  }
  // The Actions column always stays: it is the only way to open a row.
  const setAll = (show: boolean) => save(Object.fromEntries(options.map((c) => [c.key, show || c.key.startsWith("actions")])))
  return {
    options,
    visible,
    onToggle: (k: string) => save({ ...visible, [k]: !visible[k] }),
    onSelectAll: () => setAll(true),
    onHideAll: () => setAll(false),
  }
}
