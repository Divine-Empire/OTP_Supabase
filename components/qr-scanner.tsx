"use client"

import { useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Camera, ScanLine, X } from "lucide-react"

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

const CAMERA_KEY = "qrCameraId" // the camera last picked on this device

// Android Chrome labels read "camera2 0, facing back"; a camera that names no side (e.g. a top one) is shown by number.
function cameraNames(cams: MediaDeviceInfo[]): string[] {
  const side = cams.map((c, i) => (/front|user/i.test(c.label) ? "Front" : /back|rear|environment/i.test(c.label) ? "Rear" : /\btop\b/i.test(c.label) ? "Top" : `Camera ${i + 1}`))
  return side.map((n, i) => (side.filter((x) => x === n).length > 1 ? `${n} ${side.slice(0, i + 1).filter((x) => x === n).length}` : n))
}

// "scanner" on devices with a built-in barcode scanner (e.g. TVS HS65), which types the code into the focused text box.
const MODE_KEY = "qrScanMode"
const savedScannerMode = () => typeof window !== "undefined" && localStorage.getItem(MODE_KEY) === "scanner"
const OPEN_EVENT = "qr-scanner-open" // sent by the scanner that opens, so every other one closes

// The box a built-in scanner types into. The code ends with Enter/Tab or, if the device sends neither, a short pause.
function ScannerBox({ label, onScan }: { label: string; onScan: (raw: string) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lockTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [ready, setReady] = useState(false)
  const [last, setLast] = useState("")

  const flush = () => {
    clearTimeout(timer.current)
    const raw = ref.current?.value.trim()
    if (!raw) return
    ref.current!.value = ""
    setLast(raw)
    onScan(raw)
  }

  // Android opens no on-screen keyboard for a read-only box, so it is read-only just while it gets the focus or a tap.
  // inputMode="none" would be simpler, but it also blocks scanners that type through the keyboard (TVS HS65).
  const lock = () => {
    clearTimeout(lockTimer.current)
    if (ref.current) ref.current.readOnly = true
  }
  const unlockSoon = () => {
    clearTimeout(lockTimer.current)
    lockTimer.current = setTimeout(() => {
      if (ref.current) ref.current.readOnly = false
    }, 150)
  }

  useEffect(() => {
    const focusBox = () => {
      lock()
      ref.current?.focus({ preventScroll: true })
      unlockSoon()
    }
    focusBox()
    // A tapped button keeps the focus, and the next scan's Enter would press it again: take the focus back.
    const refocus = (e: MouseEvent) => {
      const target = e.target as Element
      if (e.detail === 0 || target.closest("input, textarea, select, label, [role=combobox]")) return
      if (ref.current?.closest("[role=dialog]")?.contains(target)) focusBox()
    }
    document.addEventListener("click", refocus, true) // capture: runs before the tapped button can remove itself
    return () => {
      document.removeEventListener("click", refocus, true)
      clearTimeout(timer.current)
      clearTimeout(lockTimer.current)
    }
  }, [])

  return (
    <div className="max-w-[480px] space-y-1">
      <Input
        ref={ref}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        aria-label={label}
        placeholder={ready ? "Ready: press the scan button" : "Tap here, then scan"}
        className={`h-14 text-center font-medium ${ready ? "border-emerald-600 bg-emerald-50 placeholder:text-emerald-800" : "border-amber-500 bg-amber-50 placeholder:text-amber-800"}`}
        onPointerDown={(e) => e.pointerType !== "mouse" && lock()}
        onPointerUp={unlockSoon}
        onPointerCancel={unlockSoon}
        onFocus={() => setReady(true)}
        onBlur={() => setReady(false)}
        onInput={() => {
          clearTimeout(timer.current)
          timer.current = setTimeout(flush, 300)
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && !(e.key === "Tab" && e.currentTarget.value)) return
          e.preventDefault()
          flush()
        }}
      />
      {last && <p className="break-all text-xs text-muted-foreground">Last scan: {last}</p>}
    </div>
  )
}

// QR scanner: the camera, or the device's own scanner (the switch shows on
// continuous scanners, each device remembers its choice). On a device with several cameras a button per camera
// shows under the preview; the picked one is used again next time.
//  - default (single-shot): clicking the button opens the camera, and the
//    moment a QR decodes it calls onScan(raw) once and closes the camera.
//  - continuous: the camera stays open after each decode (same QR is ignored
//    for a short window so one label isn't counted repeatedly) until the user
//    closes it with the (X) icon. autoStart opens it on mount.
// Opening one scanner closes any other that is open.
export function QrScanner({
  onScan,
  onError,
  label = "Scan Item QR",
  continuous = false,
  autoStart = false,
  previewHeight = 220,
}: {
  onScan: (rawValue: string) => void
  onError?: (message: string) => void
  label?: string
  continuous?: boolean
  autoStart?: boolean
  previewHeight?: number
}) {
  const containerId = `qr-scanner-${useId().replace(/:/g, "")}`
  const scannerRef = useRef<any>(null)
  const capturedRef = useRef(false) // guards against duplicate decode callbacks firing before stop() finishes
  const lastRef = useRef<{ text: string; at: number }>({ text: "", at: 0 })
  const onScanRef = useRef(onScan)
  const mountedRef = useRef(true)
  onScanRef.current = onScan
  const [active, setActive] = useState(false)
  const [scannerMode, setScannerMode] = useState(savedScannerMode)
  const [starting, setStarting] = useState(false)

  // A camera can only be stopped once it has started, so a start that was cancelled or replaced meanwhile closes itself.
  const runRef = useRef(0)
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
  const [cameraId, setCameraId] = useState("")

  const release = async () => {
    const instance = scannerRef.current
    scannerRef.current = null
    if (instance) {
      try {
        await instance.stop()
        await instance.clear()
      } catch {
        // already stopped / never started — safe to ignore
      }
    }
  }

  const stop = async () => {
    runRef.current++
    if (mountedRef.current) {
      setActive(false)
      setStarting(false)
    }
    await release()
  }

  // picked: the camera the user tapped. Without it: the remembered camera, else the rear one.
  const start = async (picked?: string) => {
    const run = ++runRef.current
    window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: containerId }))
    const useScanner = savedScannerMode()
    setScannerMode(useScanner)
    if (useScanner) {
      setStarting(false)
      setActive(true)
      return release()
    }
    setStarting(true)
    capturedRef.current = false
    lastRef.current = { text: "", at: 0 }
    // html5-qrcode measures the target container's width/height as soon as
    // start() is called, so the container must be visible first: mark it
    // active, then start the camera; roll back to hidden if start() fails.
    setActive(true)
    const open = async (camera: string | { facingMode: string }) => {
      const { Html5Qrcode } = await import("html5-qrcode")
      if (run !== runRef.current) return
      const instance = new Html5Qrcode(containerId)
      await instance.start(
        camera,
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
      if (run !== runRef.current) {
        await instance.stop()
        instance.clear()
        return
      }
      scannerRef.current = instance
      setCameraId(instance.getRunningTrackSettings().deviceId || "")
      // Camera names are only readable once permission is given, i.e. from here on.
      setCameras((await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput"))
    }
    try {
      await release() // phones cannot open a second camera while one is running
      const saved = localStorage.getItem(CAMERA_KEY)
      const rear = { facingMode: "environment" }
      if (picked) {
        await open(picked)
        if (run === runRef.current) localStorage.setItem(CAMERA_KEY, picked)
      } else if (saved) {
        await open(saved).catch(() => open(rear)) // the remembered camera may be unplugged or renamed
      } else await open(rear)
    } catch (err: any) {
      if (run !== runRef.current) return
      console.error("Failed to start QR scanner:", err)
      onError?.(err?.message || "Could not access the camera. Check camera permissions.")
      setActive(false)
    } finally {
      if (run === runRef.current) setStarting(false)
    }
  }

  useEffect(() => {
    mountedRef.current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    if (autoStart) timer = setTimeout(() => void start(), 350) // let the dialog finish opening so the container has a width
    const onOtherOpen = (e: Event) => {
      if ((e as CustomEvent).detail === containerId) return
      setScannerMode(savedScannerMode())
      void stop()
    }
    window.addEventListener(OPEN_EVENT, onOtherOpen)
    return () => {
      window.removeEventListener(OPEN_EVENT, onOtherOpen)
      mountedRef.current = false
      if (timer) clearTimeout(timer)
      stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const switchMode = () => {
    localStorage.setItem(MODE_KEY, scannerMode ? "camera" : "scanner")
    void start()
  }

  const cameraOn = active && !scannerMode

  return (
    <div className={active ? (continuous ? "w-full" : "w-full space-y-2") : continuous ? "flex flex-wrap gap-2" : ""}>
      {active && scannerMode && <ScannerBox label={label} onScan={(raw) => onScanRef.current(raw)} />}
      <div className={cameraOn && continuous ? "relative w-full max-w-[480px]" : "contents"}>
        <div
          id={containerId}
          className={
            cameraOn
              ? "rounded-lg overflow-hidden border bg-black [&_video]:!w-full [&_video]:!h-full [&_video]:!object-cover"
              : "hidden"
          }
          style={continuous ? { width: "100%", maxWidth: 480, height: previewHeight } : { width: "100%", maxWidth: 480 }}
        />
        {cameraOn && continuous && (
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
      {cameraOn && cameras.length > 1 && (
        <div role="group" aria-label="Camera" className="mt-2 flex max-w-[480px] flex-wrap gap-2">
          {cameraNames(cameras).map((name, i) => (
            <Button
              key={cameras[i].deviceId}
              type="button"
              variant={cameras[i].deviceId === cameraId ? "default" : "outline"}
              aria-pressed={cameras[i].deviceId === cameraId}
              disabled={starting}
              onClick={() => cameras[i].deviceId !== cameraId && start(cameras[i].deviceId)}
              className="h-10 min-w-20 flex-1"
            >
              {name}
            </Button>
          ))}
        </div>
      )}
      {!active ? (
        <Button type="button" variant="outline" onClick={() => start()} disabled={starting} className="gap-2">
          {scannerMode ? <ScanLine className="h-4 w-4" /> : <Camera className="h-4 w-4" />}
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
      {continuous && (
        <Button type="button" variant="ghost" onClick={switchMode} disabled={starting} className={`gap-2 ${active ? "mt-2" : ""}`}>
          {scannerMode ? <Camera className="h-4 w-4" /> : <ScanLine className="h-4 w-4" />}
          {scannerMode ? "Use camera" : "Use device scanner"}
        </Button>
      )}
    </div>
  )
}
