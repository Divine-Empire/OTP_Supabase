"use client"

import { useEffect, useState } from "react"
import { ArrowLeft, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { getCertificateFormat } from "./certificate-formats/formats"
import { certificatesPdfBlob } from "./certificate-formats/certificates-pdf.jsx"
import type { CertificateSnapshot } from "./certificate-formats/batch-certificate-dialog"

type Step = "edit" | "preview"

// Calibration Certificate History -> Edit Certificate. Customer Name and Address are the only
// editable fields; they apply to every certificate of the wave (numbers stay the same) and the
// wave's PDF is regenerated and replaced.
export function EditCertificateDialog({
  order,
  onOpenChange,
  onSaved,
}: {
  order: any | null
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}) {
  const open = !!order
  const [snapshot, setSnapshot] = useState<CertificateSnapshot | null>(null)
  const [invoiceNumber, setInvoiceNumber] = useState("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [customerName, setCustomerName] = useState("")
  const [address, setAddress] = useState("")
  const [orig, setOrig] = useState({ customerName: "", address: "" })
  const [hasAddress, setHasAddress] = useState(false)
  const [step, setStep] = useState<Step>("edit")
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const releasePreview = () =>
    setPreviewUrl((url) => {
      if (url) URL.revokeObjectURL(url)
      return null
    })

  useEffect(() => {
    if (!order) {
      releasePreview()
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    setStep("edit")
    setSnapshot(null)
    fetch(`/api/otp-supabase/calibration/edit-certificate?calibrationId=${encodeURIComponent(order.id)}`)
      .then((r) => r.json())
      .then((json) => {
        if (cancelled) return
        if (!json.success) throw new Error(json.error || "Could not load the certificate details")
        const snap: CertificateSnapshot = json.data.snapshot
        const first = snap.certs[0]?.values || {}
        const withAddress = snap.certs.find((c) => "address" in c.values)
        setSnapshot(snap)
        setInvoiceNumber(json.data.invoiceNumber || "")
        setCustomerName(first.customerName || "")
        setHasAddress(!!withAddress)
        setAddress(withAddress?.values.address || "")
        setOrig({ customerName: first.customerName || "", address: withAddress?.values.address || "" })
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : "Could not load the certificate details"))
      .finally(() => !cancelled && setLoading(false))
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id])

  const changed = customerName.trim() !== orig.customerName.trim() || (hasAddress && address.trim() !== orig.address.trim())

  // The saved certificates with the two edited fields applied to each of them (what the server stores too).
  const edited = () =>
    (snapshot?.certs || []).map((c) => ({
      formatId: c.formatId,
      values: { ...c.values, customerName: customerName.trim(), ...("address" in c.values ? { address: address.trim() } : {}) },
    }))

  const handlePreview = async () => {
    if (!customerName.trim()) return toast.error("Customer Name is required")
    setBusy(true)
    try {
      const blob = await certificatesPdfBlob(edited())
      releasePreview()
      setPreviewUrl(URL.createObjectURL(blob))
      setStep("preview")
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not build the preview")
    } finally {
      setBusy(false)
    }
  }

  const handleSave = async () => {
    if (!order) return
    setBusy(true)
    try {
      const blob = await certificatesPdfBlob(edited())
      const safeInv = String(invoiceNumber || order.orderNo || "order").trim().replace(/[/\\?%*:|"<>]/g, "_").replace(/\s+/g, "_")
      const form = new FormData()
      form.append("file", new File([blob], `calibration_certificate_${safeInv}.pdf`, { type: "application/pdf" }))
      const up = await (await fetch("/api/otp-supabase/calibration/certificate-upload", { method: "POST", body: form })).json()
      if (!up.success) throw new Error(up.error || "PDF upload failed")

      const res = await (
        await fetch("/api/otp-supabase/calibration/edit-certificate", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ calibrationId: order.id, customerName, address, pdfUrl: up.url }),
        })
      ).json()
      if (!res.success) throw new Error(res.error || "Could not save the changes")
      toast.success("Certificates updated and the PDF replaced.")
      onOpenChange(false)
      onSaved()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save the changes")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="flex max-h-[90vh] max-w-2xl flex-col overflow-hidden">
        <DialogHeader>
          <DialogTitle>Edit Certificate{order?.orderNo ? ` - ${order.orderNo}` : ""}</DialogTitle>
          <DialogDescription>
            Customer Name and Address change on every certificate of this order. Certificate numbers stay the same and the PDF is replaced.
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading...
          </div>
        ) : error ? (
          <p className="py-6 text-sm text-destructive">{error}</p>
        ) : step === "edit" ? (
          <>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
              <div className="space-y-1.5">
                <Label htmlFor="ec-customer">Customer Name *</Label>
                <Input id="ec-customer" value={customerName} onChange={(e) => setCustomerName(e.target.value)} />
              </div>
              {hasAddress ? (
                <div className="space-y-1.5">
                  <Label htmlFor="ec-address">Address</Label>
                  <Textarea id="ec-address" rows={3} value={address} onChange={(e) => setAddress(e.target.value)} />
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">These certificates have no Address field; only the Company Name can be edited.</p>
              )}
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-muted-foreground">Certificates in this order ({snapshot?.certs.length || 0}) - numbers are not changed</p>
                <ul className="max-h-40 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-2 text-xs">
                  {(snapshot?.certs || []).map((c, i) => (
                    <li key={i} className="flex justify-between gap-3">
                      <span className="truncate">{c.itemName || getCertificateFormat(c.formatId)?.name}</span>
                      <span className="shrink-0 font-medium">{c.values.certificateNo}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t pt-3">
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
                Cancel
              </Button>
              <Button onClick={handlePreview} disabled={busy || !changed || !customerName.trim()}>
                {busy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}Preview
              </Button>
            </div>
          </>
        ) : (
          <>
            <iframe title="Certificate preview" src={previewUrl || undefined} className="min-h-[55vh] w-full flex-1 rounded-md border" />
            <div className="flex justify-between gap-2 border-t pt-3">
              <Button variant="outline" onClick={() => setStep("edit")} disabled={busy}>
                <ArrowLeft className="mr-1.5 h-4 w-4" />Back
              </Button>
              <Button onClick={handleSave} disabled={busy}>
                {busy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}Save &amp; Replace PDF
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
