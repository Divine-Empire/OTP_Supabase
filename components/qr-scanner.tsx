"use client"

import { useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Camera, X } from "lucide-react"

// Serial Generation (Purchase-FMS-Supabase) encodes each item's QR as a
// plain delimited string: "itemName/itemCode/serialNo" or
// "itemName/itemCode/serialNo/encodedDate" when a warranty/expiry date is
// set. See Purchase-FMS-Supabase/stage-pages/serial-generation/serial-generation.tsx
// (generateQRSvgString / generateLabelPngDataUrl) for the producing side.
//
// serialNo itself is generated there as `SN-${vendorCode}/${encodedDate}/${seq}`
// (stage-pages/serial-generation/serial-generation.tsx, the `prefix` const)
// — it already contains "/" characters, and always starts with "SN-".
// itemCode can *also* contain "/": when an item has no code registered in
// Purchase-FMS-Supabase's item master, it falls back to the literal string
// "N/A" (baked into the actual QR content there, not just its on-screen
// label — see `itemCodeMap[itemName] || "N/A"` in serial-generation.tsx).
// So a fixed part-count split is unsafe in both directions; instead find
// where the "SN-" serial segment starts and treat everything between
// itemName and that point as itemCode (rejoining it if it had its own "/").
export interface ScannedQrItem {
  itemName: string
  itemCode: string
  serialNo: string
}

export function parseItemQr(raw: string): ScannedQrItem | null {
  const parts = raw.split("/").map((p) => p.trim())
  if (parts.length < 3) return null
  const itemName = parts[0]
  let serialStart = parts.findIndex((p, i) => i >= 2 && p.startsWith("SN-"))
  if (serialStart === -1) serialStart = 2 // unrecognized serial format — fall back to the plain 3-part shape
  const itemCode = parts.slice(1, serialStart).join("/")
  const serialNo = parts.slice(serialStart).join("/")
  if (!itemName || !itemCode || !serialNo) return null
  return { itemName, itemCode, serialNo }
}

// Camera-based QR scanner.
//  - default (single-shot): clicking the button opens the camera, and the
//    moment a QR decodes it calls onScan(raw) once and closes the camera.
//  - continuous: the camera stays open after each decode (same QR is ignored
//    for a short window so one label isn't counted repeatedly) until the user
//    closes it with the (X) icon. autoStart opens it on mount.
// stopSignal: bump the number to make the scanner stop itself (used so only
// one camera runs at a time). onActiveChange reports camera open/close.
export function QrScanner({
  onScan,
  onError,
  label = "Scan Item QR",
  continuous = false,
  autoStart = false,
  stopSignal,
  onActiveChange,
  previewHeight = 220,
}: {
  onScan: (rawValue: string) => void
  onError?: (message: string) => void
  label?: string
  continuous?: boolean
  autoStart?: boolean
  stopSignal?: number
  onActiveChange?: (active: boolean) => void
  previewHeight?: number
}) {
  const containerId = `qr-scanner-${useId().replace(/:/g, "")}`
  const scannerRef = useRef<any>(null)
  const capturedRef = useRef(false) // guards against duplicate decode callbacks firing before stop() finishes
  const lastRef = useRef<{ text: string; at: number }>({ text: "", at: 0 })
  const onScanRef = useRef(onScan)
  const onActiveChangeRef = useRef(onActiveChange)
  const mountedRef = useRef(true)
  onScanRef.current = onScan
  onActiveChangeRef.current = onActiveChange
  const [active, setActive] = useState(false)
  const [starting, setStarting] = useState(false)

  const stop = async () => {
    const instance = scannerRef.current
    scannerRef.current = null
    if (mountedRef.current) setActive(false)
    onActiveChangeRef.current?.(false)
    if (instance) {
      try {
        await instance.stop()
        await instance.clear()
      } catch {
        // already stopped / never started — safe to ignore
      }
    }
  }

  const start = async () => {
    setStarting(true)
    capturedRef.current = false
    lastRef.current = { text: "", at: 0 }
    // html5-qrcode measures the target container's width/height as soon as
    // start() is called, so the container must be visible first: mark it
    // active, then start the camera; roll back to hidden if start() fails.
    setActive(true)
    onActiveChangeRef.current?.(true)
    try {
      const { Html5Qrcode } = await import("html5-qrcode")
      const instance = new Html5Qrcode(containerId)
      scannerRef.current = instance
      await instance.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 200, height: 200 } },
        (decodedText: string) => {
          if (continuous) {
            const now = Date.now()
            const last = lastRef.current
            if (decodedText === last.text && now - last.at < 1500) {
              lastRef.current = { text: decodedText, at: now } // still pointing at the same label
              return
            }
            lastRef.current = { text: decodedText, at: now }
            onScanRef.current(decodedText)
            return
          }
          if (capturedRef.current) return // already handled this scan, ignore repeat frames
          capturedRef.current = true
          onScanRef.current(decodedText)
          stop() // single-shot: auto-close the camera the moment a QR is read
        },
        () => {
          // per-frame decode misses are normal while aiming the camera — ignored
        }
      )
      if (!mountedRef.current) await stop()
    } catch (err: any) {
      console.error("Failed to start QR scanner:", err)
      onError?.(err?.message || "Could not access the camera. Check camera permissions.")
      scannerRef.current = null
      if (mountedRef.current) setActive(false)
      onActiveChangeRef.current?.(false)
    } finally {
      if (mountedRef.current) setStarting(false)
    }
  }

  useEffect(() => {
    mountedRef.current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    if (autoStart) timer = setTimeout(() => void start(), 350) // let the dialog finish opening so the container has a width
    return () => {
      mountedRef.current = false
      if (timer) clearTimeout(timer)
      stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (stopSignal === undefined) return
    if (scannerRef.current) void stop()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopSignal])

  return (
    <div className={active ? (continuous ? "w-full" : "space-y-2") : ""}>
      <div className={active && continuous ? "relative w-full max-w-[480px]" : "contents"}>
        <div
          id={containerId}
          className={
            active
              ? "rounded-lg overflow-hidden border bg-black [&_video]:!w-full [&_video]:!h-full [&_video]:!object-cover"
              : "hidden"
          }
          style={continuous ? { width: "100%", maxWidth: 480, height: previewHeight } : { width: "100%", maxWidth: 480 }}
        />
        {active && continuous && (
          <Button
            type="button"
            size="icon"
            variant="secondary"
            onClick={stop}
            aria-label="Close camera"
            className="absolute right-2 top-2 h-8 w-8 rounded-full"
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>
      {!active ? (
        <Button type="button" variant="outline" onClick={start} disabled={starting} className="gap-2">
          <Camera className="h-4 w-4" />
          {starting ? "Starting camera..." : label}
        </Button>
      ) : (
        !continuous && (
          <Button type="button" variant="outline" onClick={stop} className="gap-2">
            <X className="h-4 w-4" />
            Cancel Scan
          </Button>
        )
      )}
    </div>
  )
}
