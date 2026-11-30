"use client"

import { useEffect, useMemo, useState } from "react"
import { CheckCircle2, ExternalLink, Loader2, XCircle } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"

type Row = {
  id: string
  quotationNo: string
  companyName: string
  contactNumber: string
  invoiceNumber: string
  certificateUpload: string
  lastError: string
  sendable: boolean
}

type Failure = { id: string; error: string }

const BATCH = 10

// Calibration Certificate History -> WhatsApp. Lists every certificate (whole History, not just the
// visible page) whose WhatsApp status is still blank, all ticked; "Send WhatsApp" messages each one's
// Contact Number with the certificate PDF and the DB logs each success. The loader stays until every
// request has finished, then the sent / failed counts are shown.
export function WhatsappDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (open: boolean) => void; onDone: () => void }) {
  const [rows, setRows] = useState<Row[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [progress, setProgress] = useState(0)
  const [total, setTotal] = useState(0)
  const [outcome, setOutcome] = useState<{ sent: number; failed: Failure[] } | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    setOutcome(null)
    setProgress(0)
    fetch("/api/otp-supabase/calibration/whatsapp")
      .then((r) => r.json())
      .then((json) => {
        if (cancelled) return
        if (!json.success) throw new Error(json.error || "Could not load the list")
        const list: Row[] = json.data
        setRows(list)
        setSelected(new Set(list.filter((r) => r.sendable).map((r) => r.id)))
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : "Could not load the list"))
      .finally(() => !cancelled && setLoading(false))
    return () => {
      cancelled = true
    }
  }, [open])

  const sendable = useMemo(() => rows.filter((r) => r.sendable), [rows])
  const allChecked = sendable.length > 0 && sendable.every((r) => selected.has(r.id))
  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const handleSend = async () => {
    const ids = rows.filter((r) => selected.has(r.id)).map((r) => r.id)
    if (ids.length === 0) return
    setSending(true)
    setTotal(ids.length)
    setProgress(0)
    let sent = 0
    const failed: Failure[] = []
    try {
      for (let i = 0; i < ids.length; i += BATCH) {
        const batch = ids.slice(i, i + BATCH)
        try {
          const res = await (
            await fetch("/api/otp-supabase/calibration/whatsapp", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ids: batch }),
            })
          ).json()
          if (!res.success) throw new Error(res.error || "Request failed")
          const results: { id: string; status: string; error?: string }[] = res.results || []
          for (const r of results) {
            if (r.status === "sent") sent++
            else if (r.status === "failed") failed.push({ id: r.id, error: r.error || "Failed" })
          }
          // Rows the server dropped (no longer pending / not accessible) count as failed.
          const seen = new Set(results.map((r) => r.id))
          for (const id of batch) if (!seen.has(id)) failed.push({ id, error: "Not sent (already sent or not accessible)" })
        } catch (e) {
          const msg = e instanceof Error ? e.message : "Request failed"
          for (const id of batch) failed.push({ id, error: msg })
        }
        setProgress(Math.min(i + BATCH, ids.length))
      }
    } finally {
      setSending(false)
      setOutcome({ sent, failed })
      if (failed.length === 0) toast.success(`${sent} WhatsApp message${sent === 1 ? "" : "s"} sent.`)
      else toast.error(`${sent} sent, ${failed.length} failed.`)
      onDone()
    }
  }

  const rowById = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows])

  return (
    <Dialog open={open} onOpenChange={(o) => !sending && onOpenChange(o)}>
      <DialogContent className="flex max-h-[90vh] max-w-4xl flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>Send Certificate on WhatsApp</DialogTitle>
          <DialogDescription>
            Certificates whose WhatsApp status is blank. The certificate PDF is sent to each Contact Number.
          </DialogDescription>
        </DialogHeader>

        {sending ? (
          <div className="flex flex-col items-center justify-center gap-3 py-16 text-sm">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
            <p className="font-medium">Sending WhatsApp messages... {progress} / {total}</p>
            <p className="text-xs text-muted-foreground">Please keep this window open until all requests are done.</p>
          </div>
        ) : outcome ? (
          <>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto py-2">
              <div className="grid grid-cols-2 gap-3">
                <div className="flex items-center gap-2 rounded-md border bg-emerald-50 p-3 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300">
                  <CheckCircle2 className="h-5 w-5" />
                  <div>
                    <p className="text-2xl font-semibold leading-none">{outcome.sent}</p>
                    <p className="text-xs">Sent</p>
                  </div>
                </div>
                <div className="flex items-center gap-2 rounded-md border bg-red-50 p-3 text-red-800 dark:bg-red-950/30 dark:text-red-300">
                  <XCircle className="h-5 w-5" />
                  <div>
                    <p className="text-2xl font-semibold leading-none">{outcome.failed.length}</p>
                    <p className="text-xs">Failed</p>
                  </div>
                </div>
              </div>
              {outcome.failed.length > 0 && (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">Failed messages (they stay in the list for the next try)</p>
                  <ul className="max-h-60 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-2 text-xs">
                    {outcome.failed.map((f) => {
                      const r = rowById.get(f.id)
                      return (
                        <li key={f.id} className="flex justify-between gap-3">
                          <span className="truncate">
                            {r?.companyName || f.id} {r?.contactNumber ? `(${r.contactNumber})` : ""}
                          </span>
                          <span className="shrink-0 text-red-600">{f.error}</span>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </div>
            <div className="flex justify-end border-t pt-3">
              <Button onClick={() => onOpenChange(false)}>Close</Button>
            </div>
          </>
        ) : loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading...
          </div>
        ) : error ? (
          <p className="py-6 text-sm text-destructive">{error}</p>
        ) : rows.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">Every certificate has already been sent on WhatsApp.</p>
        ) : (
          <>
            <div className="min-h-0 flex-1 overflow-auto rounded-md border">
              <Table>
                <TableHeader className="sticky top-0 bg-card">
                  <TableRow>
                    <TableHead className="w-10">
                      <Checkbox
                        checked={allChecked}
                        onCheckedChange={(v) => setSelected(v ? new Set(sendable.map((r) => r.id)) : new Set())}
                        aria-label="Select all"
                      />
                    </TableHead>
                    <TableHead>Quotation No.</TableHead>
                    <TableHead>Company Name</TableHead>
                    <TableHead>Contact Number</TableHead>
                    <TableHead>Certificate Upload</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>
                        <Checkbox checked={selected.has(r.id)} disabled={!r.sendable} onCheckedChange={(v) => toggle(r.id, !!v)} />
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">{r.quotationNo || "-"}</TableCell>
                      <TableCell className="text-xs">{r.companyName || "-"}</TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {r.contactNumber || "-"}
                        {!r.sendable && <span className="ml-1 text-red-600">({r.certificateUpload ? "invalid number" : "no PDF"})</span>}
                        {r.sendable && r.lastError && (
                          <span className="ml-1 text-amber-600" title={r.lastError}>
                            (last try failed)
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs">
                        {r.certificateUpload ? (
                          <a href={r.certificateUpload} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
                            View <ExternalLink className="h-3 w-3" />
                          </a>
                        ) : (
                          "-"
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="flex items-center justify-between gap-2 border-t pt-3">
              <p className="text-xs text-muted-foreground">
                {selected.size} of {rows.length} selected
              </p>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  Cancel
                </Button>
                <Button onClick={handleSend} disabled={selected.size === 0}>
                  Send WhatsApp ({selected.size})
                </Button>
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
