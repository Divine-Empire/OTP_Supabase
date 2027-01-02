"use client"

import { Fragment, useState, useEffect, useMemo, useRef } from "react"
import { MainLayout } from "@/components/layout/main-layout"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu"
import { Trash2, RefreshCw, Eye, ScanLine, ArrowLeftRight, Bell, SlidersHorizontal, Loader2 } from "lucide-react"
import { useServerHistory } from "@/hooks/use-server-history"
import { stageDeepLink } from "@/lib/deep-link"
import { useAuth } from "@/components/auth-provider"
import { mapCheckInventoryRowToUI, formatDateTime, urgentAllowedNow, URGENT_WINDOW_MSG } from "@/lib/otp-utils"
import { filterByAccess, crmNameOptionsFrom } from "@/lib/access"
import { QrScanner, parseItemQr } from "@/components/qr-scanner"
import { toast } from "@/components/ui/use-toast"
import { MobileRecordCard } from "@/components/mobile-record-card"
import { ScannedItemListPdfButton } from "./scanned_item_list_pdf"
import { StatusTabs, ColumnSelector, FilterSearch, FilterChips, DataTable, StageFiltersDialog, useStageFilters } from "@/components/shared"
import { plannedActualFirst } from "@/lib/stage-columns"

// One row per distinct item (grouped by itemMatchKey), not per QR scan.
// Purchase-FMS-Supabase's serial format is "SN-<vendorCode>/<encodedDate>/<seq>"
// (see qr-scanner.tsx) — items that get an individually-numbered label (seq
// present, e.g. ".../001", ".../002") are usually countable physical units:
// each distinct serial scanned becomes its own sub-row under the item, and
// qty defaults to the count of those sub-rows. But Purchase-FMS-Supabase's
// Serial Generation also has a "No" (bulk) toggle that still stamps a
// numbered label (seq present) while that ONE label actually stands in for
// the whole lift's quantity (N units, one shared serial) — indistinguishable
// from a real per-unit serial by the label alone. So qty here is hand-editable
// for numbered items too (same as bulk), defaulting to the sub-row count;
// removing a sub-row (a bad scan) still recomputes it back to that count.
// Items whose label has no per-unit sequence (seq empty, e.g. ".../BF0GAF/")
// aren't individually serialized — re-scanning the same label just
// re-confirms the same item, so there are no sub-rows and qty is filled in
// by hand from the start.
interface ScanRow {
  itemName: string
  itemCode: string
  qty: string
  serials: string[] // numbered sub-rows for this item; empty for a non-serialized (bulk) item
}

// Accessories aren't part of the order's own item list -- they're
// Purchase-FMS-Supabase items too (same QR format/QrScanner), just scanned
// separately and kept as a summary count only (name + qty, no serial
// traceability -- see OTP_Supabase/Database/48_item_description_and_accessories_column.sql).
interface AccessoryScanRow {
  itemName: string
  itemCode: string
  qty: number
}

// The trailing segment of the serial (after the last "/") is the per-unit
// sequence number. Present -> this label uniquely identifies one physical
// unit. Empty -> the label is shared across the whole batch/bulk item.
function isNumberedSerial(serialNo: string): boolean {
  const lastSegment = serialNo.split("/").pop() || ""
  return lastSegment.trim() !== ""
}

// Per-item compare result: order's expected qty vs what got scanned+entered.
interface CompareItem {
  itemCode: string
  itemName: string
  orderedQty: number
  scannedQty: number
  shortageQty: number
  serials: string[] // carried through from the matching ScanRow, for traceability in otp_check_inventory.items
  shortageLedgerId?: string // present only on a "repeat" scan — which otp_check_inventory_shortage row this item addresses
  // Cross-order qty another order's Pre-Invoice step freed up for this same
  // item name (see Database/55_otp_released_stock.sql) — informational only,
  // never auto-added to scannedQty or subtracted from shortageQty.
  releasedStockAvailable?: { qty: number; fromOrderNo: string }[]
  // Part of this item's (fresh) shortage the packer covers with a Stock
  // Transfer from another godown instead of an Indent. Stays in Packing List
  // pending until the transferred stock lands. 0 = whole shortage -> Indent.
  transferQty: number
  srnRequired: boolean // lto_item_commons.srn_required: one distinct serial per packed unit, mandatory
  wantSerials?: boolean // other items: the packer ticked "Add serials" (optional)
}

const SRN_PLACEHOLDER = "SN-V123/BFAAAG/123"
// Serial out of a scanned label (full item QR, or a bare serial); null = label of another item.
const scannedSerial = (raw: string, itemName: string) => {
  const q = parseItemQr(raw)
  return q ? (itemMatchKey(q.itemName) === itemMatchKey(itemName) ? q.serialNo : null) : raw.trim()
}
const trimmedSerials = (it: CompareItem) => it.serials.slice(0, it.scannedQty).map((s) => (s || "").trim())
// What blocks Submit for this item (empty string = fine): SRN items need every unit's serial, all distinct.
function serialProblem(it: CompareItem): string {
  const given = trimmedSerials(it).filter(Boolean)
  if (new Set(given.map((s) => s.toUpperCase())).size !== given.length) return "the same serial is entered twice"
  if (it.srnRequired && it.scannedQty > 0 && given.length !== it.scannedQty) return `${it.scannedQty - given.length} serial(s) missing`
  return ""
}

// What IMS says about one order item at the order's own location.
interface StockRow {
  itemName: string
  availableQty: number | null // free (on hand - reserved); null = IMS doesn't know this item
  serials: { serialNo: string; itemCode: string; inDate: string | null }[]
  elsewhere: { locationCode: string; label: string; availableQty: number }[]
}

interface StockInfo {
  available: boolean // false = stock unknown (IMS unreachable, or the order has no location yet)
  reason?: string
  location: string | null
  locationCode: string | null
  orderNo: string | null
  imsUrl: string | null
  byName: Record<string, StockRow>
}

// Shared key for matching a scanned item against an order's item list.
//
// item_code is NOT a reliable match key here, even when it looks present
// and valid on both sides: otp_orders.items.item_code is resolved from
// lto_items (Lead-To-Order's own catalog), while the QR's item_code comes
// from Purchase-FMS-Supabase's separate, unsynced item master — two
// independent catalogs that don't share codes for the same physical item
// (confirmed: lto_items has "ManiQuip-BAR BENDING MACHINE MQB-52 PRO" as
// BTH12553, while Purchase-FMS-Supabase has no code for it at all, so its
// QR carries the literal placeholder "N/A" — see qr-scanner.tsx). Matching
// by code was previously the default, with a fallback to name only when
// one side's code was missing/"N/A" — but that still fails the moment
// exactly one side happens to have a real (just different-system) code,
// which is the common case, not the exception.
//
// item_name is the only field both systems populate consistently for the
// same item, so it's the sole match key. Used by both the scan-time
// belongs-to-this-order check and the compare-time qty grouping so they
// can't drift apart again.
//
// Renamed items: lto_items names were changed to Tally names (table lto_item_renames), so an
// order created earlier may carry the old name while the QR / manual pick carries the new one
// (or the reverse). The API sends old -> new aliases and both map to the same key.
let nameAliases: Record<string, string> = {}
function itemMatchKey(name?: string | null) {
  const k = (name || "").trim().toLowerCase()
  return nameAliases[k] ?? k
}

// Scan-in-progress draft persistence — so an accidental tab close/browser
// crash mid-scan doesn't force starting over from zero. Keyed by order +
// username (not just order) so a shared warehouse PC doesn't leak one
// user's in-progress scan into another's session. Device/browser-local
// only, by design — there's no server-side draft table, nothing to clean
// up there, and switching devices simply starts fresh (acceptable: the
// alternative, a synced server draft, is a much bigger feature for a
// problem this already fully solves).
const DRAFT_TTL_MS = 48 * 60 * 60 * 1000 // 48h — old enough to be stale, not so old it surprises someone
function draftKey(orderId: string, username: string) {
  return `packing-list-draft:${orderId}:${username}`
}
function saveDraft(orderId: string, username: string, scanRows: ScanRow[], accessoryScanRows: AccessoryScanRow[]) {
  try {
    if (scanRows.length === 0 && accessoryScanRows.length === 0) {
      localStorage.removeItem(draftKey(orderId, username))
      return
    }
    localStorage.setItem(
      draftKey(orderId, username),
      JSON.stringify({ savedAt: Date.now(), scanRows, accessoryScanRows })
    )
  } catch {
    // Storage full/unavailable (private browsing etc.) — the scan itself
    // still works, it just won't survive a crash. Not worth surfacing.
  }
}
function loadDraft(orderId: string, username: string): { scanRows: ScanRow[]; accessoryScanRows: AccessoryScanRow[] } | null {
  try {
    const raw = localStorage.getItem(draftKey(orderId, username))
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed?.savedAt || Date.now() - parsed.savedAt > DRAFT_TTL_MS) {
      localStorage.removeItem(draftKey(orderId, username))
      return null
    }
    return { scanRows: parsed.scanRows || [], accessoryScanRows: parsed.accessoryScanRows || [] }
  } catch {
    return null
  }
}
function clearDraft(orderId: string, username: string) {
  try {
    localStorage.removeItem(draftKey(orderId, username))
  } catch {
    // ignore
  }
}



// Column definitions for Pending tab — same base columns as Order Acceptable
// (stage-1-specific columns like isOrderAcceptable/orderAcceptanceChecklist/
// remarks and the never-implemented dispatch/delivery columns are dropped;
// this stage's own outcome columns are added in historyColumns below).
const baseColumns = [
  { key: "actions", label: "Actions", searchable: false },
  // Priority dropdown + Hold/Unhold, inline. Pending-side only (History drops it below).
  { key: "actions2", label: "Actions 2", searchable: false },
  { key: "holdBy", label: "Hold/Unhold By", searchable: true },
  { key: "holdAt", label: "Hold/Unhold At", searchable: false },
  { key: "status", label: "Status", searchable: true },
  { key: "timestamp", label: "Order Received", searchable: true },
  { key: "orderNo", label: "Order No.", searchable: true },
  { key: "crmName", label: "CRM Name", searchable: true },
  { key: "quotationNo", label: "Quotation No.", searchable: true },
  { key: "companyName", label: "Company Name", searchable: true },
  { key: "contactPersonName", label: "Contact Person Name", searchable: true },
  { key: "contactNumber", label: "Contact Number", searchable: true },
  { key: "billingAddress", label: "Billing Address", searchable: true },
  { key: "shippingAddress", label: "Shipping Address", searchable: true },
  { key: "paymentMode", label: "Payment Mode", searchable: true },
  { key: "paymentTerms", label: "Payment Terms(In Days)", searchable: true },
  { key: "itemList", label: "Item List", searchable: false },
  { key: "transportMode", label: "Transport Mode", searchable: true },
  { key: "destination", label: "Destination", searchable: true },
  { key: "poNumber", label: "Po Number", searchable: true },
  { key: "quotationCopy", label: "Quotation Copy", searchable: true },
  { key: "acceptanceCopy", label: "Acceptance Copy", searchable: true },
  { key: "offerShow", label: "Offer Show", searchable: true },
  { key: "conveyedForRegistration", label: "Conveyed For Registration Form", searchable: true },
  { key: "totalOrderQty", label: "Total Order Qty", searchable: true },
  { key: "amount", label: "Amount", searchable: true },
  { key: "planned", label: "Planned", searchable: true },
]

// Pending: the order's item / qty list lives inside the Process form now (Original / Packed / Remaining),
// so the Item List and Total Order Qty columns are only kept on History.
const PENDING_REMOVED = new Set(["itemList", "totalOrderQty"])

// Long text (addresses, remarks) is clipped with "…"; tap/click toggles the full text. Hover tooltips
// don't exist on phones, so the tap is the way to read it there (the hover title still works on desktop).
function ExpandableText({ value }: { value: any }) {
  const [open, setOpen] = useState(false)
  if (value === null || value === undefined || value === "") return <>{value}</>
  const text = typeof value === "string" ? value : undefined
  return (
    <div
      role="button"
      tabIndex={0}
      title={text ? `${text}\n(click to ${open ? "collapse" : "expand"})` : undefined}
      onClick={() => setOpen((o) => !o)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          setOpen((o) => !o)
        }
      }}
      className={`cursor-pointer ${open ? "max-w-full whitespace-normal break-words" : "max-w-full truncate md:max-w-[200px]"} ${
        open ? "md:max-w-[320px]" : ""
      }`}
    >
      {value}
    </div>
  )
}

// One-line description with "…"; click toggles the full text.
function ClampedText({ text, className = "" }: { text: string; className?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <p onClick={() => setOpen((o) => !o)} title={open ? "Click to collapse" : "Click to expand"} className={`cursor-pointer break-words ${open ? "whitespace-pre-wrap" : "truncate"} ${className}`}>
      {text}
    </p>
  )
}

// Columns visible by default (desktop + mobile), in display order; everything else starts hidden and is
// listed after them. The action columns (Process / Edit) always stay visible so rows remain usable.
const DEFAULT_VISIBLE_ORDER = ["actions", "historyEdit", "planned", "orderNo", "quotationNo", "companyName", "shippingAddress", "quotationCopy"]
const DEFAULT_VISIBLE_COLUMNS = new Set(DEFAULT_VISIBLE_ORDER)
function visibleFirst<T extends { key: string }>(cols: T[]): T[] {
  const shown = DEFAULT_VISIBLE_ORDER.map((k) => cols.find((c) => c.key === k)).filter((c): c is T => !!c)
  return [...shown, ...cols.filter((c) => !DEFAULT_VISIBLE_COLUMNS.has(c.key))]
}
const pendingColumns = visibleFirst(plannedActualFirst(baseColumns.filter((col) => !PENDING_REMOVED.has(col.key))))
// "Actions 2" stays hidden by default but sits right after "Actions" once enabled.
pendingColumns.splice(pendingColumns.findIndex((c) => c.key === "actions2"), 1)
pendingColumns.splice(1, 0, baseColumns.find((c) => c.key === "actions2")!)

// Pending sub-tabs, by the (stored) scan type. "repeat" is shown to users as "Partial".
const PENDING_TABS = [
  { id: "new", label: "New", scanType: "new" },
  { id: "partial", label: "Partial", scanType: "repeat" },
  { id: "updated", label: "Updated", scanType: "updated" },
] as const
// "hold" (On-Hold) shows the same pending rows, just the held ones.
const isPendingTab = (tab: string) => tab !== "history"

// Column visibility + the mobile controls toggle are remembered per user in this browser's localStorage.
const colsKey = (user: string, tab: "pending" | "history") => `otp-packing-list-cols-v2:${user}:${tab}`
const CONTROLS_KEY = "otp-packing-list-controls-open"
function loadSavedCols(user: string, tab: "pending" | "history", defaults: Record<string, boolean>) {
  try {
    const saved = JSON.parse(localStorage.getItem(colsKey(user, tab)) || "null")
    if (!saved || typeof saved !== "object") return defaults
    // Columns added later (or removed) fall back to their default instead of breaking the saved set.
    return Object.fromEntries(Object.keys(defaults).map((k) => [k, typeof saved[k] === "boolean" ? saved[k] : defaults[k]]))
  } catch {
    return defaults
  }
}

// Column definitions for History tab — base columns + this stage's own outcome
const historyColumns = visibleFirst(plannedActualFirst([
  { key: "historyEdit", label: "Edit", searchable: false },
  { key: "preInvoiceStatus", label: "Pre-Invoice", searchable: false },
  ...baseColumns
    .filter((col) => col.key !== "actions" && col.key !== "actions2")
    .flatMap((col) => (col.key === "itemList" ? [col, { key: "itemsPacked", label: "Items Packed", searchable: false }] : [col])),
  { key: "availabilityStatus", label: "Availability Status", searchable: true },
  { key: "inventoryRemarks", label: "Remarks", searchable: true },
  { key: "accessories", label: "Accessories", searchable: true },
  { key: "actual", label: "Actual", searchable: true },
  { key: "overResolvedItems", label: "Quotation Mismatch", searchable: false },
]))

export default function CheckInventoryPage() {
  const [orders, setOrders] = useState<any[]>([])
  const [historyPage, setHistoryPage] = useState(1)
  const [historyPageSize, setHistoryPageSize] = useState(50)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedOrder, setSelectedOrder] = useState<any>(null)
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  // Scan Items form: the Order Items reference list is hidden by default (toggle ON = hidden).
  const [hideOrderItems, setHideOrderItems] = useState(true)
  // Updated orders list only the changed items; this shows the whole quotation instead.
  const [showAllItems, setShowAllItems] = useState(false)
  useEffect(() => setShowAllItems(false), [selectedOrder?.orderId])
  useEffect(() => {
    if (isDialogOpen) setHideOrderItems(true)
  }, [isDialogOpen])

  // Scan -> Compare -> Preview flow
  const [dialogStep, setDialogStep] = useState<"scan" | "preview">("scan")
  const [scanRows, setScanRows] = useState<ScanRow[]>([])
  const [scannerError, setScannerError] = useState<string | null>(null)
  // Continuous camera: valid scans land here first ("Just scanned"); one tap on
  // "Add to Scanned List" moves them into scanRows. Discarded if the dialog closes.
  const [stagedRows, setStagedRows] = useState<ScanRow[]>([])
  const stagedRowsRef = useRef<ScanRow[]>([])
  const scanRowsRef = useRef<ScanRow[]>([])
  const scanQueueRef = useRef<Promise<void>>(Promise.resolve())
  // Only one camera at a time: bumping a signal stops that scanner.
  const [itemStopSignal, setItemStopSignal] = useState(0)
  const [accessoryStopSignal, setAccessoryStopSignal] = useState(0)
  const [accessoryScanRows, setAccessoryScanRows] = useState<AccessoryScanRow[]>([])
  const [accessoryScannerError, setAccessoryScannerError] = useState<string | null>(null)
  const [compareItems, setCompareItems] = useState<CompareItem[]>([])
  const [stockInfo, setStockInfo] = useState<StockInfo | null>(null)
  const [stockLoading, setStockLoading] = useState(false)

  // Manual Entry States
  const [manualEntryMode, setManualEntryMode] = useState<"item" | "accessory" | null>(null)
  const [manualSearchQuery, setManualSearchQuery] = useState("")
  const [manualSearchResults, setManualSearchResults] = useState<any[]>([])
  const [manualSearchOpen, setManualSearchOpen] = useState(false)
  const [manualSelectedName, setManualSelectedName] = useState("")
  // Only ever populated by clicking a search-result row (not free typing) —
  // used for accessories, which have no order-item record to look a code up
  // from. Order items resolve their own code from the order's own item
  // list instead (see handleAddManualItem), since that's already more
  // reliable (resolved server-side via lto_items in enrichOrderItemsWithCode).
  const [manualSelectedItemCode, setManualSelectedItemCode] = useState("")
  const [manualHasSerial, setManualHasSerial] = useState(false)
  const [manualQty, setManualQty] = useState("1")
  const [manualSerials, setManualSerials] = useState<string[]>([""])

  useEffect(() => {
    if (!manualSearchQuery) {
      setManualSearchResults([])
      return
    }
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/otp-supabase/lto-items?search=${encodeURIComponent(manualSearchQuery)}`)
        const data = await res.json()
        if (data.success) {
          setManualSearchResults(data.data)
          setManualSearchOpen(true)
        }
      } catch (err) {
        console.error("Search error", err)
      }
    }, 300)
    return () => clearTimeout(timer)
  }, [manualSearchQuery])

  const [computedStatus, setComputedStatus] = useState<"Available" | "Not Available" | "Partial" | "">("")
  const [itemListDialogOpen, setItemListDialogOpen] = useState(false)
  const [itemListDialogItems, setItemListDialogItems] = useState<any[]>([])
  // History: the wave's own packed items (otp_check_inventory.items), not the order's item list.
  const [packedDialogOrder, setPackedDialogOrder] = useState<any | null>(null)
  const packedItems = useMemo(
    () =>
      ((packedDialogOrder?.inventoryItems || []) as any[])
        .filter((it) => Number(it.scanned_qty) > 0)
        .map((it) => ({ itemCode: it.item_code, itemName: it.item_name, qty: Number(it.scanned_qty) })),
    [packedDialogOrder]
  )
  const [searchTerm, setSearchTerm] = useState("")
  // "all" | "new" | "partial" | "updated" | "hold" (pending) | "history". ?tab=pending links (dashboard, search) open All.
  const [currentTab, setCurrentTab] = useState("new")
  // Phones: the toolbar (search / filters / edits / refresh / columns) can be folded away for more room.
  const [controlsOpen, setControlsOpen] = useState(false)
  const [selectedColumn] = useState("all")
  const [availabilityFilter, setAvailabilityFilter] = useState<string>("all")
  // History: show only waves not yet processed downstream (still editable)
  const [onlyEditable, setOnlyEditable] = useState(false)

  // History edit dialog
  const [editWave, setEditWave] = useState<any>(null)
  const [editScanned, setEditScanned] = useState<Record<string, string>>({})
  const [removedSerials, setRemovedSerials] = useState<Record<string, string[]>>({}) // item_name -> serials of the units being cut
  const [serialInput, setSerialInput] = useState<Record<string, string>>({})
  const [addedSerials, setAddedSerials] = useState<Record<string, string[]>>({}) // item_name -> serials of the units a raise adds

  // Notifications (bell)
  const [notifications, setNotifications] = useState<any[]>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [openNotification, setOpenNotification] = useState<any>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [visiblePendingColumns, setVisiblePendingColumns] = useState<Record<string, boolean>>(
    pendingColumns.reduce((acc, col) => ({ ...acc, [col.key]: DEFAULT_VISIBLE_COLUMNS.has(col.key) }), {})
  )
  const [visibleHistoryColumns, setVisibleHistoryColumns] = useState<Record<string, boolean>>(
    historyColumns.reduce((acc, col) => ({ ...acc, [col.key]: DEFAULT_VISIBLE_COLUMNS.has(col.key) }), {})
  )

  const { user: currentUser } = useAuth()
  const stageFilters = useStageFilters(currentUser, currentTab === "history")
  const { matches, historyCrm } = stageFilters
  useEffect(() => {
    // Read here, not in useState: during an in-app navigation the first render still sees the previous page's URL.
    const link = stageDeepLink()
    setSearchTerm(link.q)
    if (link.tab) setCurrentTab(link.tab === "history" ? "history" : "all")
    stageFilters.set({ due: link.due, crms: link.crms, locations: link.locations })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Restore this user's saved column choice (per tab) and the toolbar toggle; save on every change after that.
  const colsUser = currentUser?.username || "shared"
  const [colsLoadedFor, setColsLoadedFor] = useState<string | null>(null)
  useEffect(() => {
    setVisiblePendingColumns(
      loadSavedCols(colsUser, "pending", pendingColumns.reduce((acc, col) => ({ ...acc, [col.key]: DEFAULT_VISIBLE_COLUMNS.has(col.key) }), {}))
    )
    setVisibleHistoryColumns(
      loadSavedCols(colsUser, "history", historyColumns.reduce((acc, col) => ({ ...acc, [col.key]: DEFAULT_VISIBLE_COLUMNS.has(col.key) }), {}))
    )
    try {
      setControlsOpen(localStorage.getItem(CONTROLS_KEY) === "1")
    } catch {}
    setColsLoadedFor(colsUser)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colsUser])
  useEffect(() => {
    if (colsLoadedFor !== colsUser) return
    try {
      localStorage.setItem(colsKey(colsUser, "pending"), JSON.stringify(visiblePendingColumns))
      localStorage.setItem(colsKey(colsUser, "history"), JSON.stringify(visibleHistoryColumns))
    } catch {}
  }, [visiblePendingColumns, visibleHistoryColumns, colsLoadedFor, colsUser])
  const toggleControls = () =>
    setControlsOpen((open) => {
      try {
        localStorage.setItem(CONTROLS_KEY, open ? "0" : "1")
      } catch {}
      return !open
    })

  // History: one server page per request (search / CRM / access rules run in SQL).
  const history = useServerHistory({
    url: "/api/otp-supabase/packing-list?status=history",
    map: mapCheckInventoryRowToUI,
    active: currentTab === "history",
    page: historyPage,
    pageSize: historyPageSize,
    search: searchTerm,
    crmName: historyCrm,
    extra: { availability: availabilityFilter, editable: onlyEditable ? "true" : "all" },
  })
  const processedOrders = history.rows
  const processedTotal = history.total
  const processedLoading = history.loading
  const loadProcessedOrders = history.reload
  const [subGodown, setSubGodown] = useState("")
  const [subGodownOptions, setSubGodownOptions] = useState<string[]>([])

  useEffect(() => {
    fetch("/api/otp-supabase/dropdowns?category=sub_godown")
      .then((res) => res.json())
      .then((json) => {
        if (json.success && Array.isArray(json.data)) {
          setSubGodownOptions(json.data.map((d: { value: string }) => d.value))
        }
      })
      .catch((err) => console.error("Failed to load sub-godown options:", err))
  }, [])

  // Hold / unhold / priority of an order. The server stamps who did it; the row is updated in place.
  const [holdBusy, setHoldBusy] = useState<Set<string>>(new Set())
  const updateHoldPriority = async (order: any, action: "hold" | "unhold" | "priority", priority?: "urgent" | "regular") => {
    if (holdBusy.has(order.orderId)) return
    setHoldBusy((p) => new Set(p).add(order.orderId))
    try {
      const res = await fetch("/api/otp-supabase/packing-list", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.orderId, action, priority }),
      })
      const json = await res.json()
      if (!json.success) throw new Error(json.error || "Update failed")
      const d = json.data
      setOrders((prev) =>
        prev.map((o) =>
          o.orderId === order.orderId ? { ...o, isHold: d.is_hold, priority: d.priority, holdBy: d.hold_by || "", holdAt: formatDateTime(d.hold_at) } : o
        )
      )
      toast({
        title: action === "hold" ? "Order on hold" : action === "unhold" ? "Order unheld" : `Priority set to ${priority === "urgent" ? "Urgent" : "Regular"}`,
        description: `Order ${order.orderNo}`,
      })
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" })
    } finally {
      setHoldBusy((p) => {
        const n = new Set(p)
        n.delete(order.orderId)
        return n
      })
    }
  }

  // Fetch pending orders from Supabase API
  const fetchOrders = async () => {
    setLoading(true)
    setError(null)

    try {
      const response = await fetch("/api/otp-supabase/packing-list?status=pending")
      const result = await response.json()

      if (result.success && Array.isArray(result.data)) {
        nameAliases = result.nameAliases || {}
        const ordersData = result.data.map(mapCheckInventoryRowToUI)
        setOrders(ordersData)
      } else {
        setOrders([])
      }
    } catch (err: any) {
      console.error("Error fetching orders data:", err)
      setError(err.message)
      setOrders([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchOrders()
  }, [])

  // Autosave the in-progress scan to localStorage — see saveDraft's comment
  // above itemMatchKey. Only while the dialog is actually open (so closing
  // via Cancel, with nothing scanned, doesn't write an empty draft over a
  // previously-restored one before the user's had a chance to act).
  useEffect(() => {
    if (!isDialogOpen || !selectedOrder) return
    const orderId = selectedOrder.orderId || selectedOrder.id
    if (!orderId) return
    saveDraft(orderId, currentUser?.username || "shared", scanRows, accessoryScanRows)
  }, [isDialogOpen, selectedOrder, scanRows, accessoryScanRows, currentUser?.username])

  // Role-based access: 'user' role only sees rows matching their assigned
  // CRM names and location (Settings > User Management) — see lib/access.ts.
  // admin is unrestricted.

  // Update the filteredOrders useMemo to include role-based filtering
  const filteredOrders = useMemo(() => {
    // An order on hold is not due, same as on the dashboard.
    let filtered = filterByAccess(orders, currentUser).filter((o) => matches(o.isHold ? { ...o, plannedAt: null } : o))

    if (searchTerm) {
      filtered = filtered.filter((order) => {
        if (selectedColumn === "all") {
          const searchableFields = pendingColumns
            .filter((col) => col.searchable)
            .map((col) => String(order[col.key] || "").toLowerCase())
          // Also matches any item on the order's own item list.
          const term = searchTerm.toLowerCase()
          return (
            searchableFields.some((field) => field.includes(term)) ||
            ((order.orderItemSummary || []) as { item_name?: string }[]).some((it) => String(it.item_name || "").toLowerCase().includes(term))
          )
        } else {
          const fieldValue = String(order[selectedColumn] || "").toLowerCase()
          return fieldValue.includes(searchTerm.toLowerCase())
        }
      })
    }

    return filtered
  }, [orders, searchTerm, selectedColumn, currentUser, matches])

  // Filter orders based on status (pre-filtered by fetchOrders)
  // Each pending sub-tab shows one kind of wave: New / Partial (stored as "repeat") / Updated.
  // Held orders leave New / Partial / Updated and show only in On-Hold and All.
  const pendingCounts = useMemo(
    () =>
      ({
        ...Object.fromEntries(PENDING_TABS.map((t) => [t.id, filteredOrders.filter((o) => !o.isHold && o.tab === t.scanType).length])),
        hold: filteredOrders.filter((o) => o.isHold).length,
        all: filteredOrders.length,
      }) as Record<string, number>,
    [filteredOrders]
  )
  const pendingOrders = useMemo(() => {
    const tab = PENDING_TABS.find((t) => t.id === currentTab)
    const rows = currentTab === "all" ? filteredOrders : currentTab === "hold" ? filteredOrders.filter((o) => o.isHold) : filteredOrders.filter((o) => !o.isHold && (!tab || o.tab === tab.scanType))
    // Urgent first; the sort is stable, so the existing order is kept inside each group.
    return [...rows].sort((a, b) => Number(b.priority === "urgent") - Number(a.priority === "urgent"))
  }, [filteredOrders, currentTab])

  const crmNameOptions = useMemo(
    () => Array.from(new Set([...crmNameOptionsFrom(filterByAccess(orders, currentUser)), ...(history.facets.crmName || [])])).sort(),
    [orders, currentUser, history.facets]
  )

  // Filter processed orders based on search term
  // Update the filteredProcessedOrders useMemo
  // Already filtered and paged by the server.

  // History is server-paged (hooks/use-server-history.ts): this just asks for a refetch.
  const handleProcessedTabClick = () => {
    setHistoryPage(1)
    loadProcessedOrders()
  }

  const historyTotalPages = Math.ceil(processedTotal / historyPageSize) || 1
  // Filters can shrink the list under the current page.
  useEffect(() => { setHistoryPage(1) }, [searchTerm, selectedColumn, availabilityFilter, historyCrm, onlyEditable])
  const historyPageRows = processedOrders

  const activeColumns = useMemo(() => {
    const cols = isPendingTab(currentTab) ? pendingColumns : historyColumns
    const visibleMap = isPendingTab(currentTab) ? visiblePendingColumns : visibleHistoryColumns
    return cols.filter((col) => visibleMap[col.key])
  }, [currentTab, visiblePendingColumns, visibleHistoryColumns])

  const handleTabChange = (tab: string) => {
    setCurrentTab(tab)
    if (tab === "history") {
      setHistoryPage(1)
      loadProcessedOrders()
    }
  }

  const tabs = useMemo(
    () => [
      { id: "all", label: "All", count: pendingCounts.all },
      ...PENDING_TABS.map((t) => ({ id: t.id as string, label: t.label, count: pendingCounts[t.id] })),
      { id: "history", label: "History", count: processedTotal },
      { id: "hold", label: "On-Hold", count: pendingCounts.hold },
    ],
    [pendingCounts, processedTotal]
  )

  const activeChips = useMemo(() => {
    const chips = [...stageFilters.chips]
    if (currentTab === "history" && availabilityFilter !== "all") {
      chips.push({
        key: "availability",
        label: `Status: ${availabilityFilter}`,
        onRemove: () => setAvailabilityFilter("all"),
      })
    }
    if (currentTab === "history" && onlyEditable) {
      chips.push({
        key: "editable",
        label: "Editable Only",
        onRemove: () => setOnlyEditable(false),
      })
    }
    return chips
  }, [stageFilters.chips, availabilityFilter, onlyEditable, currentTab])

  const clearHistoryFilters = () => {
    setAvailabilityFilter("all")
    setOnlyEditable(false)
  }

  const handleClearAllFilters = () => {
    setSearchTerm("")
    stageFilters.clear()
    clearHistoryFilters()
  }

  const getColumnMinWidth = (key: string) => {
    switch (key) {
      case "actions": return "120px"
      case "actions2": return "190px"
      case "itemList": return "130px"
      case "itemsPacked": return "130px"
      case "orderNo": return "120px"
      case "quotationNo": return "150px"
      case "companyName": return "250px"
      case "contactPersonName": return "180px"
      case "contactNumber": return "140px"
      case "billingAddress":
      case "shippingAddress": return "200px"
      case "isOrderAcceptable": return "150px"
      case "orderAcceptanceChecklist": return "250px"
      case "remarks": return "200px"
      case "availabilityStatus": return "150px"
      case "inventoryRemarks": return "200px"
      default: return "160px"
    }
  }

  const notificationUser = currentUser?.username || ""

  const fetchNotifications = async () => {
    if (!notificationUser) return
    try {
      const res = await fetch(`/api/otp-supabase/notifications?stage=packing-list&username=${encodeURIComponent(notificationUser)}`)
      const json = await res.json()
      if (json.success) {
        setNotifications(json.data)
        setUnreadCount(json.unread)
      }
    } catch (err) {
      console.error("Failed to load notifications:", err)
    }
  }

  useEffect(() => {
    fetchNotifications()
    // Keyed on the user only: fetchNotifications is re-created every render, listing it would refetch on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notificationUser])

  const handleOpenNotification = async (n: any) => {
    setOpenNotification(n)
    if (n.read) return
    await fetch("/api/otp-supabase/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [n.id], username: notificationUser }),
    })
    fetchNotifications()
  }

  // The CRM's edit request (if any) decides what can change: only its items, prefilled with the requested qty.
  const requestedItem = (order: any, name: string) =>
    order?.editRequest?.items?.find((x: any) => x.item_name.trim().toLowerCase() === name.trim().toLowerCase())

  const handleOpenHistoryEdit = (order: any) => {
    setEditWave(order)
    setRemovedSerials({})
    setAddedSerials({})
    setSerialInput({})
    setEditScanned(
      Object.fromEntries(
        (order.inventoryItems || []).map((it: any) => [it.item_name, String(requestedItem(order, it.item_name)?.to_qty ?? it.scanned_qty ?? 0)])
      )
    )
  }

  // Notification "Click to View": load that one wave (it may be on any History page) and open its edit form.
  const openRequestedWave = async (n: any) => {
    try {
      const res = await fetch(`/api/otp-supabase/packing-list?status=history&page=1&inventoryId=${n.inventory_id}`)
      const row = (await res.json()).data?.[0]
      const wave = row && mapCheckInventoryRowToUI(row)
      if (!wave?.editRequest) {
        toast({ title: "Nothing to update", description: "This request was already applied or withdrawn." })
        return
      }
      setOpenNotification(null)
      handleOpenHistoryEdit(wave)
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" })
    }
  }

  // SRN items: every unit a raise adds needs its own distinct serial.
  const addedProblem = (it: any) => {
    const add = (Number(editScanned[it.item_name]) || 0) - (Number(it.scanned_qty) || 0)
    if (add <= 0) return ""
    const given = (addedSerials[it.item_name] || []).slice(0, add).map((s) => (s || "").trim()).filter(Boolean)
    if (new Set(given.map((s) => s.toUpperCase())).size !== given.length) return "the same serial is entered twice"
    return it.srn_required && given.length !== add ? `${add - given.length} serial(s) missing` : ""
  }
  const editBlocked = (editWave?.inventoryItems || []).some((it: any) => addedProblem(it))

  const handleSaveHistoryEdit = async () => {
    if (!editWave || editBlocked) return
    setIsSubmitting(true)
    try {
      const res = await fetch("/api/otp-supabase/packing-list", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inventoryId: editWave.inventoryId,
          editedBy: currentUser?.fullName || currentUser?.username || "Unknown",
          items: Object.entries(editScanned).map(([item_name, qty]) => ({ item_name, scanned_qty: Number(qty) })),
          removedSerials,
          addedSerials,
        }),
      })
      const json = await res.json()
      if (!json.success) throw new Error(json.error || "Update failed")
      setEditWave(null)
      await Promise.all([handleProcessedTabClick(), fetchNotifications()])
      toast({
        title: "Saved",
        description: json.changes?.length ? `Saved — ${json.changes.length} item(s) changed.` : "No changes to save.",
      })
    } catch (err: any) {
      toast({ title: "Error", description: err.message, variant: "destructive" })
    } finally {
      setIsSubmitting(false)
    }
  }

  // Column visibility handlers
  const togglePendingColumn = (columnKey: string) => {
    setVisiblePendingColumns((prev) => ({
      ...prev,
      [columnKey]: !prev[columnKey],
    }))
  }

  const toggleHistoryColumn = (columnKey: string) => {
    setVisibleHistoryColumns((prev) => ({
      ...prev,
      [columnKey]: !prev[columnKey],
    }))
  }

  const defaultCols = (cols: { key: string }[]) =>
    cols.reduce((acc, col) => ({ ...acc, [col.key]: DEFAULT_VISIBLE_COLUMNS.has(col.key) }), {} as Record<string, boolean>)
  const resetColumns = () =>
    isPendingTab(currentTab) ? setVisiblePendingColumns(defaultCols(pendingColumns)) : setVisibleHistoryColumns(defaultCols(historyColumns))

  const showAllPendingColumns = () => {
    setVisiblePendingColumns(pendingColumns.reduce((acc, col) => ({ ...acc, [col.key]: true }), {}))
  }

  const hideAllPendingColumns = () => {
    setVisiblePendingColumns(pendingColumns.reduce((acc, col) => ({ ...acc, [col.key]: col.key === "actions" }), {}))
  }

  const showAllHistoryColumns = () => {
    setVisibleHistoryColumns(historyColumns.reduce((acc, col) => ({ ...acc, [col.key]: true }), {}))
  }

  const hideAllHistoryColumns = () => {
    setVisibleHistoryColumns(historyColumns.reduce((acc, col) => ({ ...acc, [col.key]: false }), {}))
  }



  const handleProcess = (order: any) => {
    setSelectedOrder(order)
    setDialogStep("scan")

    const orderId = order.orderId || order.id
    const username = currentUser?.username || "shared"
    const draft = orderId ? loadDraft(orderId, username) : null
    setScanRows(draft?.scanRows || [])
    setStagedRows([])
    setAccessoryScanRows(draft?.accessoryScanRows || [])
    if (draft) {
      toast({
        title: "Draft restored",
        description: `${draft.scanRows.length} item(s) and ${draft.accessoryScanRows.length} accessor${draft.accessoryScanRows.length === 1 ? "y" : "ies"} from your last unsaved scan were restored.`,
      })
    }

    setScannerError(null)
    setAccessoryScannerError(null)
    setCompareItems([])
    setComputedStatus("")
    setManualEntryMode(null)
    setManualSearchQuery("")
    setManualSelectedName("")
    setManualSelectedItemCode("")
    setManualHasSerial(false)
    setManualQty("1")
    setManualSerials([""])
    setSubGodown("")
    setIsDialogOpen(true)
    fetchStock(order)
  }

  // Free qty / serials at this order's location, and where else each item is
  // free. Best-effort: any failure just leaves stock "unknown" and the flow
  // works exactly as before.
  const fetchStock = async (order: any) => {
    setStockInfo(null)
    setStockLoading(true)
    try {
      const res = await fetch("/api/otp-supabase/stock-availability", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: order.orderId || order.id,
          items: (order.rawItems || []).map((it: any) => ({ item_name: it.item_name, quantity: it.quantity })),
        }),
      })
      const json = await res.json()
      if (!json.success) return
      setStockInfo({
        available: !!json.available,
        reason: json.reason,
        location: json.location,
        locationCode: json.locationCode,
        orderNo: json.orderNo,
        imsUrl: json.imsUrl,
        byName: Object.fromEntries((json.items || []).map((r: StockRow) => [itemMatchKey(r.itemName), r])),
      })
    } catch (err) {
      console.warn("Stock availability lookup failed (non-blocking):", err)
    } finally {
      setStockLoading(false)
    }
  }

  // Scan-time check against IMS. Only a CLEAR conflict blocks (the serial is
  // in another godown, already dispatched, or held by another order); a serial
  // IMS has never seen, or IMS being unreachable, never blocks.
  const checkSerialsWithIms = async (serialNos: string[]): Promise<{ blockedReason: string | null; unknown: string[] }> => {
    const order = selectedOrder
    if (!order || serialNos.length === 0 || !stockInfo?.locationCode) return { blockedReason: null, unknown: [] }
    try {
      const res = await fetch("/api/otp-supabase/stock-serial-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.orderId || order.id, serialNos }),
      })
      const json = await res.json()
      if (!json.success || !json.checked) return { blockedReason: null, unknown: [] }
      for (const r of json.results as any[]) {
        if (r.conflict === "OTHER_LOCATION") {
          return { blockedReason: `Serial ${r.serialNo} is in ${r.currentLocation || "another godown"}, not in ${stockInfo.location}.`, unknown: [] }
        }
        if (r.conflict === "ALREADY_OUT") {
          return { blockedReason: `Serial ${r.serialNo} was already dispatched/returned (status: ${r.status}).`, unknown: [] }
        }
        if (r.conflict === "RESERVED_ELSEWHERE") {
          return { blockedReason: `Serial ${r.serialNo} is already reserved for another order.`, unknown: [] }
        }
      }
      return { blockedReason: null, unknown: (json.results as any[]).filter((r) => r.checked && !r.known).map((r) => r.serialNo) }
    } catch (err) {
      console.warn("Serial check failed (non-blocking):", err)
      return { blockedReason: null, unknown: [] }
    }
  }

  const handleAddManualItem = async () => {
    if (!manualSelectedName.trim()) {
      toast({ title: "Error", description: "Item name is required", variant: "destructive" })
      return
    }
    const qtyNum = parseInt(manualQty) || 0
    if (qtyNum <= 0) {
      toast({ title: "Error", description: "Qty must be greater than 0", variant: "destructive" })
      return
    }
  
    if (manualEntryMode === "item") {
      const orderItems: any[] = selectedOrder?.rawItems || []
      const scannedKey = itemMatchKey(manualSelectedName)
      const matchedOrderItem = orderItems.find((it) => itemMatchKey(it.item_name) === scannedKey)
      if (!matchedOrderItem) {
        toast({ title: "Item not in order", description: `"${manualSelectedName}" is not part of this order's item list.`, variant: "destructive" })
        return
      }

      const typedSerials = manualHasSerial ? manualSerials.map((s) => s.trim()).filter(Boolean) : []
      const manualCheck = await checkSerialsWithIms(typedSerials)
      if (manualCheck.blockedReason) {
        toast({ title: "Serial not usable here", description: manualCheck.blockedReason, variant: "destructive" })
        return
      }
      if (manualCheck.unknown.length > 0) {
        toast({ title: "Not in IMS stock records", description: `${manualCheck.unknown.join(", ")} — added, but IMS has no record of it.` })
      }

      setScanRows(prev => {
        const key = itemMatchKey(manualSelectedName)
        const groupIndex = prev.findIndex((g) => itemMatchKey(g.itemName) === key)
        const validSerials = manualHasSerial ? manualSerials.filter(s => s.trim() !== "") : []

        if (groupIndex === -1) {
          return [...prev, {
            itemName: manualSelectedName,
            itemCode: matchedOrderItem.item_code || "Manual",
            qty: String(qtyNum),
            serials: validSerials
          }]
        }
        
        const group = prev[groupIndex]
        const mergedSerials = Array.from(new Set([...group.serials, ...validSerials]))
        const next = [...prev]
        next[groupIndex] = {
          ...group,
          serials: mergedSerials,
          qty: String((parseInt(group.qty) || 0) + qtyNum)
        }
        return next
      })
    } else {
      // Accessory
      setAccessoryScanRows(prev => {
        const key = itemMatchKey(manualSelectedName)
        const index = prev.findIndex((r) => itemMatchKey(r.itemName) === key)
        if (index === -1) {
          return [...prev, { itemName: manualSelectedName, itemCode: manualSelectedItemCode || "Manual", qty: qtyNum }]
        }
        const next = [...prev]
        next[index] = { ...next[index], qty: next[index].qty + qtyNum }
        return next
      })
    }
  
    // Reset
    setManualEntryMode(null)
    setManualSearchQuery("")
    setManualSelectedName("")
    setManualSelectedItemCode("")
    setManualHasSerial(false)
    setManualQty("1")
    setManualSerials([""])
  }

  // Each QR scan appends one row (one physical unit's serial); the same
  // serial scanned twice is ignored rather than double-counted. Qty per row
  // is filled in by hand afterwards — scan count itself is not the qty.
  // Rejects anything not on this order's own item list (see itemMatchKey).
  const processQrScan = async (raw: string) => {
    const parsed = parseItemQr(raw)
    if (!parsed) {
      setScannerError(`Unrecognized QR: "${raw.slice(0, 60)}"`)
      toast({ title: "Unrecognized QR", description: "Item rejected.", variant: "destructive" })
      return
    }

    const orderItems: any[] = selectedOrder?.rawItems || []
    const scannedKey = itemMatchKey(parsed.itemName)
    const belongsToOrder = orderItems.some((it) => itemMatchKey(it.item_name) === scannedKey)

    if (!belongsToOrder) {
      const message = `"${parsed.itemName}" (${parsed.itemCode}) is not part of this order's item list — scan rejected.`
      setScannerError(message)
      toast({ title: "Item not in order", description: message, variant: "destructive" })
      return
    }

    setScannerError(null)
    const key = itemMatchKey(parsed.itemName)
    const numbered = isNumberedSerial(parsed.serialNo)

    // Ask IMS whether this unit can really be packed from this order's godown
    // — before it joins the list. Skipped for a unit that's already scanned.
    const alreadyHave = (rows: ScanRow[]) => rows.some((g) => g.serials.includes(parsed.serialNo))
    if (numbered && (alreadyHave(scanRowsRef.current) || alreadyHave(stagedRowsRef.current))) {
      toast({ title: "Already scanned", description: `${parsed.serialNo} is already in the list.`, variant: "destructive" })
      return
    }
    if (numbered) {
      const check = await checkSerialsWithIms([parsed.serialNo])
      if (check.blockedReason) {
        setScannerError(check.blockedReason)
        toast({ title: "Serial not usable here — scan rejected", description: check.blockedReason, variant: "destructive" })
        return
      }
      if (check.unknown.length > 0) {
        toast({ title: "Not in IMS stock records", description: `${parsed.serialNo} — added, but IMS has no record of it.` })
      }
    }

    if (!numbered && [...scanRowsRef.current, ...stagedRowsRef.current].some((g) => itemMatchKey(g.itemName) === key)) {
      toast({ title: "Already scanned", description: `${parsed.itemName} is already in the list (enter its qty there).` })
      return
    }

    toast({ title: "Item Added", description: parsed.itemName })
    setStagedRows((prev) => {
      const groupIndex = prev.findIndex((g) => itemMatchKey(g.itemName) === key)

      if (groupIndex === -1) {
        // First scan of this item.
        const newGroup: ScanRow = {
          itemName: parsed.itemName,
          itemCode: parsed.itemCode,
          qty: numbered ? "1" : "",
          serials: numbered ? [parsed.serialNo] : [],
        }
        return [...prev, newGroup]
      }

      const group = prev[groupIndex]
      if (!numbered) return prev // bulk item re-scanned — already have this item's row, nothing to add

      if (group.serials.includes(parsed.serialNo)) return prev // same physical unit scanned twice — ignore

      const serials = [...group.serials, parsed.serialNo]
      const next = [...prev]
      next[groupIndex] = { ...group, serials, qty: String(serials.length) }
      return next
    })

  }

  // The camera stays open between scans, so scans are processed one at a time
  // (each may await the IMS check) to keep duplicate detection reliable.
  const handleQrScan = (raw: string) => {
    scanQueueRef.current = scanQueueRef.current
      .then(() => processQrScan(raw))
      .catch((err) => console.error("Scan failed:", err))
    return scanQueueRef.current
  }

  // Moves everything in the "Just scanned" staging list into the Scanned Items list.
  const commitStagedRows = () => {
    const staged = stagedRowsRef.current
    if (staged.length === 0) return
    setScanRows((prev) => {
      const next = [...prev]
      for (const s of staged) {
        const idx = next.findIndex((g) => itemMatchKey(g.itemName) === itemMatchKey(s.itemName))
        if (idx === -1) {
          next.push(s)
        } else if (s.serials.length > 0) {
          const serials = [...next[idx].serials]
          for (const sn of s.serials) if (!serials.includes(sn)) serials.push(sn)
          next[idx] = { ...next[idx], serials, qty: String(serials.length) }
        }
      }
      return next
    })
    setStagedRows([])
    setScannerError(null)
    toast({ title: "Added to Scanned List", description: `${staged.length} item(s) added.` })
  }

  const removeStagedSerial = (groupIndex: number, serialIndex: number) => {
    setStagedRows((prev) => {
      const group = prev[groupIndex]
      if (!group) return prev
      const serials = group.serials.filter((_, i) => i !== serialIndex)
      if (serials.length === 0) return prev.filter((_, i) => i !== groupIndex)
      const next = [...prev]
      next[groupIndex] = { ...group, serials, qty: String(serials.length) }
      return next
    })
  }

  const removeStagedRow = (groupIndex: number) => {
    setStagedRows((prev) => prev.filter((_, i) => i !== groupIndex))
  }

  useEffect(() => {
    stagedRowsRef.current = stagedRows
  }, [stagedRows])
  useEffect(() => {
    scanRowsRef.current = scanRows
  }, [scanRows])
  // Closing the dialog discards anything still staged.
  useEffect(() => {
    if (!isDialogOpen) setStagedRows([])
  }, [isDialogOpen])

  // Accessories aren't checked against the order's item list (there's no
  // baseline to belong to) -- any valid Purchase-FMS-Supabase QR is
  // accepted. No serial traceability, just a running per-item scan count.
  const handleAccessoryQrScan = (raw: string) => {
    const parsed = parseItemQr(raw)
    if (!parsed) {
      setAccessoryScannerError(`Unrecognized QR: "${raw.slice(0, 60)}"`)
      return
    }

    setAccessoryScannerError(null)
    const key = itemMatchKey(parsed.itemName)

    setAccessoryScanRows((prev) => {
      const index = prev.findIndex((r) => itemMatchKey(r.itemName) === key)
      if (index === -1) {
        return [...prev, { itemName: parsed.itemName, itemCode: parsed.itemCode, qty: 1 }]
      }
      const next = [...prev]
      next[index] = { ...next[index], qty: next[index].qty + 1 }
      return next
    })
  }

  const updateAccessoryQty = (index: number, qty: string) => {
    setAccessoryScanRows((prev) =>
      prev.map((r, i) => (i === index ? { ...r, qty: Math.max(Number(qty) || 0, 0) } : r))
    )
  }

  const removeAccessoryRow = (index: number) => {
    setAccessoryScanRows((prev) => prev.filter((_, i) => i !== index))
  }

  // Bulk items' qty can't come from a scan count, so it's typed in by hand.
  // Numbered items default to the serial sub-row count but call this too —
  // see the ScanRow comment above for why their qty still needs hand-editing
  // (a "No"-mode bulk lift's one shared numbered label covers N units, not 1).
  const updateScanRowQty = (index: number, qty: string) => {
    setScanRows((prev) => prev.map((r, i) => (i === index ? { ...r, qty } : r)))
  }

  // Removes an entire item row (bulk items, which have no sub-rows to peel off).
  const removeScanRow = (index: number) => {
    setScanRows((prev) => prev.filter((_, i) => i !== index))
  }

  // Removes one scanned serial from a numbered item's row and recomputes
  // its qty; if that was the last serial, the whole row goes with it.
  const removeScanSerial = (groupIndex: number, serialIndex: number) => {
    setScanRows((prev) => {
      const group = prev[groupIndex]
      if (!group) return prev
      const serials = group.serials.filter((_, i) => i !== serialIndex)
      if (serials.length === 0) return prev.filter((_, i) => i !== groupIndex)
      const next = [...prev]
      next[groupIndex] = { ...group, serials, qty: String(serials.length) }
      return next
    })
  }

  // Groups scanned rows by item_code, sums their qty, and compares against
  // the order's expected item list -> per-item shortage breakdown +
  // overall status. Moves the dialog into the editable preview step.
  //
  // Must use the same "is this code actually usable" rule as handleQrScan's
  // belongsToOrder check above — a bare `it.item_code || it.item_name` was
  // treating the literal "N/A" placeholder (unregistered items in
  // Purchase-FMS-Supabase's item master — see qr-scanner.tsx) as a real,
  // matchable code, so a scanned row keyed "N/A" never matched an order
  // item keyed by its real code and silently compared as 0 scanned.
  const handleCompare = () => {
    const scannedByCode = new Map<string, { qty: number; serials: string[] }>()
    for (const row of scanRows) {
      const key = itemMatchKey(row.itemName)
      const existing = scannedByCode.get(key)
      scannedByCode.set(key, {
        qty: (existing?.qty || 0) + (Number(row.qty) || 0),
        serials: [...(existing?.serials || []), ...row.serials],
      })
    }

    const orderItems: any[] = selectedOrder?.rawItems || []
    const items: CompareItem[] = orderItems.map((it) => {
      const key = itemMatchKey(it.item_name)
      const ordered = Number(it.quantity) || 0
      const matched = scannedByCode.get(key)
      const scanned = matched?.qty || 0
      return {
        itemCode: it.item_code || "",
        itemName: it.item_name,
        orderedQty: ordered,
        scannedQty: scanned,
        shortageQty: Math.max(ordered - scanned, 0),
        serials: matched?.serials || [],
        shortageLedgerId: it.shortageLedgerId,
        releasedStockAvailable: it.releasedStockAvailable || [],
        transferQty: 0,
        srnRequired: !!it.srn_required,
      }
    })

    const totalShortage = items.reduce((s, it) => s + it.shortageQty, 0)
    const totalScanned = items.reduce((s, it) => s + it.scannedQty, 0)
    const status = totalShortage === 0 ? "Available" : totalScanned === 0 ? "Not Available" : "Partial"

    setCompareItems(items)
    setComputedStatus(status)
    setDialogStep("preview")
  }

  // Editable in the preview step — adjusting scannedQty recomputes that
  // item's shortageQty and the overall computed status.
  const updateCompareItemQty = (index: number, scannedQty: string) => {
    setCompareItems((prev) => {
      const updated = prev.map((it, i) => {
        if (i !== index) return it
        const scanned = Math.max(Number(scannedQty) || 0, 0)
        const shortageQty = Math.max(it.orderedQty - scanned, 0)
        return { ...it, scannedQty: scanned, shortageQty, transferQty: Math.min(it.transferQty, shortageQty) }
      })
      const totalShortage = updated.reduce((s, it) => s + it.shortageQty, 0)
      const totalScanned = updated.reduce((s, it) => s + it.scannedQty, 0)
      setComputedStatus(totalShortage === 0 ? "Available" : totalScanned === 0 ? "Not Available" : "Partial")
      return updated
    })
  }

  const setSerialAt = (index: number, pos: number, value: string) =>
    setCompareItems((prev) =>
      prev.map((it, i) => {
        if (i !== index) return it
        const serials = Array.from({ length: Math.max(it.serials.length, pos + 1) }, (_, k) => it.serials[k] || "")
        serials[pos] = value
        return { ...it, serials }
      })
    )
  const serialIssues = compareItems.filter((it) => serialProblem(it))

  // How much of an item's shortage could be covered by a Stock Transfer: only
  // a fresh shortage (a repeat scan's shortage already stays in Packing List),
  // and no more than is free in other godowns.
  const transferableQty = (it: CompareItem) => {
    if (it.shortageLedgerId || it.shortageQty <= 0) return 0
    const row = stockInfo?.byName[itemMatchKey(it.itemName)]
    const elsewhereFree = (row?.elsewhere || []).reduce((sum, e) => sum + e.availableQty, 0)
    return Math.min(it.shortageQty, elsewhereFree)
  }

  const updateTransferQty = (index: number, value: string) => {
    setCompareItems((prev) =>
      prev.map((it, i) =>
        i === index ? { ...it, transferQty: Math.min(Math.max(Math.floor(Number(value) || 0), 0), transferableQty(it)) } : it
      )
    )
  }

  // One Stock Transfer per source godown: each item's transfer qty is drawn
  // from the godowns that have it free, biggest stock first.
  const transferPlans = () => {
    const bySource = new Map<string, { label: string; items: { itemName: string; qty: number }[] }>()
    for (const it of compareItems) {
      let remaining = it.transferQty
      const row = stockInfo?.byName[itemMatchKey(it.itemName)]
      for (const e of [...(row?.elsewhere || [])].sort((a, b) => b.availableQty - a.availableQty)) {
        if (remaining <= 0) break
        const take = Math.min(remaining, e.availableQty)
        const plan = bySource.get(e.locationCode) || { label: e.label, items: [] }
        plan.items.push({ itemName: it.itemName, qty: take })
        bySource.set(e.locationCode, plan)
        remaining -= take
      }
    }
    return Array.from(bySource.entries()).map(([from, plan]) => ({ from, ...plan }))
  }

  // Opens IMS's Stock Transfer form with destination, items and quantities
  // already filled in, tied to this order — the transfer record then shows up
  // in IMS's movement analysis as "for order X".
  const openStockTransfer = (plan: { from: string; items: { itemName: string; qty: number }[] }) => {
    if (!stockInfo?.imsUrl || !stockInfo.locationCode) return
    const params = new URLSearchParams({
      from: plan.from,
      to: stockInfo.locationCode,
      refType: "OTP Packing List",
      ref: stockInfo.orderNo || selectedOrder?.orderNo || "",
      items: JSON.stringify(plan.items),
    })
    window.open(`${stockInfo.imsUrl}/stock-transfer?${params.toString()}`, "_blank", "noopener")
  }

  const handleSubmit = async () => {
    if (!selectedOrder || compareItems.length === 0) return
    if (serialIssues.length > 0) {
      toast({ title: "Serial numbers needed", description: serialIssues.map((it) => `${it.itemName}: ${serialProblem(it)}`).join("; "), variant: "destructive" })
      return
    }

    setIsSubmitting(true)
    setError(null)

    try {
      const orderNo = selectedOrder.orderNo || selectedOrder.id

      // Submits Stage 2 (Packing List) — inserts a row into
      // otp_check_inventory (one per scan attempt now, new or repeat),
      // queues whatever's available into otp_pre_invoice_queue, and routes
      // any shortage to either Indent Creation (first time for this order)
      // or straight back into this same Pending tab as a "repeat" via
      // otp_check_inventory_shortage — see packing-list/route.ts.
      const response = await fetch("/api/otp-supabase/packing-list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: selectedOrder.orderId || selectedOrder.id,
          items: compareItems.map((it) => ({
            item_code: it.itemCode,
            item_name: it.itemName,
            ordered_qty: it.orderedQty,
            scanned_qty: it.scannedQty,
            serials: it.srnRequired || it.wantSerials ? trimmedSerials(it).filter(Boolean) : it.serials,
            shortageLedgerId: it.shortageLedgerId,
            transfer_qty: it.transferQty,
          })),
          accessories: accessoryScanRows.map((r) => ({ item_name: r.itemName, quantity: r.qty })),
          createdBy: currentUser?.fullName || currentUser?.username || "Admin",
          subGodown: subGodown || null,
        }),
      })

      const result = await response.json()
      if (!result.success) throw new Error(result.error || "Update failed")

      clearDraft(selectedOrder.orderId || selectedOrder.id, currentUser?.username || "shared")
      setIsDialogOpen(false)
      setSelectedOrder(null)

      await fetchOrders()

      toast({
        title: "Inventory Check Updated",
        description: `Order ${orderNo} updated successfully — ${result.availabilityStatus}`,
      })
    } catch (err: any) {
      console.error("Submission error:", err)
      toast({ title: "Error", description: err.message, variant: "destructive" })
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleViewItemList = (order: any) => {
    setItemListDialogItems(order.rawItems || [])
    setItemListDialogOpen(true)
  }

  const renderCellContent = (order: any, columnKey: string) => {
    const value = order[columnKey]

    switch (columnKey) {
      case "actions":
        return currentTab === "hold" ? (
          <Button size="sm" variant="outline" disabled={holdBusy.has(order.orderId)} onClick={() => updateHoldPriority(order, "unhold")}>
            {holdBusy.has(order.orderId) && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}Unhold
          </Button>
        ) : (
          <Button size="sm" onClick={() => handleProcess(order)}>
            Process
          </Button>
        )
      case "actions2":
        return (
          <div className="flex flex-nowrap items-center gap-1.5 whitespace-nowrap">
            <Select value={order.priority} onValueChange={(v) => updateHoldPriority(order, "priority", v as "urgent" | "regular")} disabled={order.isHold || holdBusy.has(order.orderId)}>
              <SelectTrigger className="h-8 w-[96px] text-xs" aria-label="Priority">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="urgent" disabled={!urgentAllowedNow()} title={urgentAllowedNow() ? undefined : URGENT_WINDOW_MSG}>Urgent</SelectItem>
                <SelectItem value="regular">Regular</SelectItem>
              </SelectContent>
            </Select>
            <span title={!order.isHold && order.priority === "urgent" ? "Set priority to Regular before holding" : undefined}>
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                disabled={(!order.isHold && order.priority === "urgent") || holdBusy.has(order.orderId)}
                onClick={() => updateHoldPriority(order, order.isHold ? "unhold" : "hold")}
              >
                {holdBusy.has(order.orderId) && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                {order.isHold ? "Unhold" : "Hold"}
              </Button>
            </span>
          </div>
        )
      case "quotationCopy":
      // return <Badge variant={value === "Available" ? "default" : "secondary"}>{value || "N/A"}</Badge>
      case "acceptanceCopy":
        return value && (value.startsWith("http") || value.startsWith("https")) ? (
          <a href={value} target="_blank" rel="noopener noreferrer">
            <Badge variant="default">Link</Badge>
          </a>
        ) : (
          <Badge variant="secondary">{value || "N/A"}</Badge>
        )
      case "itemList":
        return (
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5 border-primary/30 bg-primary/10 text-primary hover:bg-primary/20"
            onClick={() => handleViewItemList(order)}
          >
            <Eye className="h-3.5 w-3.5" />
            View Items
          </Button>
        )
      case "itemsPacked":
        return (
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5 border-primary/30 bg-primary/10 text-primary hover:bg-primary/20"
            onClick={() => setPackedDialogOrder(order)}
          >
            <Eye className="h-3.5 w-3.5" />
            View Items
          </Button>
        )
      case "availabilityStatus":
        return (
          <Badge variant={value === "Available" ? "default" : value === "Not Available" ? "destructive" : "secondary"}>
            {value || "N/A"}
          </Badge>
        )
      case "status":
        return (
          <Badge variant={value === "Updated" ? "destructive" : (value === "Partial" || value === "Material Received") ? "secondary" : "default"}>
            {value || "New"}
          </Badge>
        )
      case "billingAddress":
      case "shippingAddress":
      case "inventoryRemarks":
        return <ExpandableText value={value} />
      case "historyEdit":
        return order.editable ? (
          <Button size="sm" variant="outline" onClick={() => handleOpenHistoryEdit(order)}>
            Edit
          </Button>
        ) : (
          <span className="text-xs text-muted-foreground">Locked</span>
        )
      case "preInvoiceStatus":
        return value === "pending" ? (
          <Badge variant="secondary">Pending</Badge>
        ) : value === "processed" ? (
          <Badge variant="default">Processed</Badge>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        )
      case "overResolvedItems": {
        const items: string[] = Array.isArray(value) ? value : []
        if (items.length === 0) return ""
        return (
          <div className="max-w-[220px]">
            <Badge variant="destructive" className="mb-1">
              ⚠ Quotation changed
            </Badge>
            <p className="text-xs text-muted-foreground whitespace-normal break-words">
              {items.join(", ")} — now wants less than what&apos;s already been processed. Can&apos;t auto-reconcile; manual
              review needed.
            </p>
          </div>
        )
      }
      default:
        return value || ""
    }
  }

  // Free stock (IMS) for one reference-table item; "compact" is the phone card's single number.
  const renderFreeStock = (it: { item_name: string; remaining?: number; ordered?: number }, mode: "full" | "compact") => {
    if (stockLoading) return <span className="text-xs text-muted-foreground">…</span>
    const row = stockInfo?.available ? stockInfo.byName[itemMatchKey(it.item_name)] : undefined
    if (!row || row.availableQty === null) return <span className="text-xs font-normal text-muted-foreground">{mode === "compact" ? "?" : "unknown"}</span>
    if (mode === "compact") return <>{row.availableQty}</>
    const need = Number(it.remaining ?? it.ordered) || 0
    const enough = row.availableQty >= need
    return (
      <div>
        <Badge variant={enough ? "default" : row.availableQty > 0 ? "secondary" : "destructive"}>{row.availableQty}</Badge>
        {row.serials[0] && (
          <p className="text-[11px] text-muted-foreground mt-1 whitespace-nowrap">
            oldest: {row.serials[0].serialNo}
            {row.serials[0].inDate ? ` (${row.serials[0].inDate})` : ""}
          </p>
        )}
      </div>
    )
  }

  if (loading) {
    return (
      <MainLayout>
        <div className="flex items-center justify-center h-64">
          <RefreshCw className="h-8 w-8 animate-spin" />
          <span className="ml-2">Loading orders...</span>
        </div>
      </MainLayout>
    )
  }

  if (error) {
    return (
      <MainLayout>
        <div className="space-y-6">
          <div className="text-center">
            <h1 className="text-2xl font-bold text-destructive">Error Loading Data</h1>
            <p className="text-muted-foreground mt-2">{error}</p>
            <Button onClick={fetchOrders} className="mt-4">
              <RefreshCw className="h-4 w-4 mr-2" />
              Retry
            </Button>
          </div>
        </div>
      </MainLayout>
    )
  }

  return (
    <MainLayout fitViewport>
      <div className="flex flex-col flex-1 min-h-0 gap-3">
        {/* One toolbar row; the table below fills the rest of the screen and scrolls inside its own card, so the page itself never scrolls. */}
        <div className="flex flex-wrap items-center gap-2">
          <StatusTabs
            tabs={tabs}
            activeTab={currentTab}
            onChange={handleTabChange}
            variant="segmented"
            compact
            className="max-md:hidden"
          />
          {/* Phones only: the same tabs as a dropdown, on one row with the controls button. */}
          <Select value={currentTab} onValueChange={handleTabChange}>
            <SelectTrigger className="h-9 min-w-0 flex-1 bg-card font-medium md:hidden" aria-label="Views"><SelectValue /></SelectTrigger>
            <SelectContent>
              {tabs.map((t) => <SelectItem key={t.id} value={t.id}>{t.label} ({t.count ?? 0})</SelectItem>)}
            </SelectContent>
          </Select>
          {/* Phones only: folds the toolbar below away to leave more room for the list. */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={toggleControls}
            aria-expanded={controlsOpen}
            aria-label={controlsOpen ? "Hide controls" : "Show controls"}
            title={controlsOpen ? "Hide controls" : "Show controls"}
            className={`h-9 w-9 shrink-0 p-0 md:hidden ${controlsOpen ? "bg-accent" : "bg-card"}`}
          >
            <SlidersHorizontal className="h-4 w-4" />
          </Button>
          <div className={`${controlsOpen ? "flex" : "hidden"} w-full flex-wrap items-center gap-2 md:contents`}>
          <FilterSearch
            value={searchTerm}
            onChange={setSearchTerm}
            placeholder="Search order, company, item, contact..."
            className="min-w-[220px] flex-1"
          />
          <StageFiltersDialog
            filters={stageFilters}
            crmNames={crmNameOptions}
            results={currentTab === "history" ? processedTotal : pendingOrders.length}
            extra={currentTab !== "history" ? undefined : {
              active: (availabilityFilter !== "all" ? 1 : 0) + (onlyEditable ? 1 : 0),
              clear: clearHistoryFilters,
              fields: (
                <>
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-muted-foreground">Status</p>
                    <Select value={availabilityFilter} onValueChange={setAvailabilityFilter}>
                      <SelectTrigger className="h-9 text-sm" aria-label="Status"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All statuses</SelectItem>
                        {["Available", "Not Available", "Partial"].map((v) => <SelectItem key={v} value={v}>{v}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-muted-foreground">
                    <Checkbox checked={onlyEditable} onCheckedChange={(c) => setOnlyEditable(c === true)} />
                    <span>Not yet processed in Pre-Invoice</span>
                  </label>
                </>
              ),
            }}
          />
          <DropdownMenu onOpenChange={(open) => open && fetchNotifications()}>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className="relative h-9 gap-1.5 text-xs font-medium border-input bg-card hover:bg-accent" aria-label="Edits" title="Edits">
                <Bell className="h-3.5 w-3.5" />
                {unreadCount > 0 && (
                  <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-destructive text-destructive-foreground text-[10px] font-bold flex items-center justify-center">
                    {unreadCount}
                  </span>
                )}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-80 max-h-96 overflow-y-auto">
              <DropdownMenuLabel>History edits</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {notifications.length === 0 ? (
                <p className="px-2 py-3 text-sm text-muted-foreground">No notifications</p>
              ) : (
                notifications.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => handleOpenNotification(n)}
                    className={`w-full text-left px-2 py-2 rounded-sm hover:bg-muted ${n.read ? "" : "bg-muted/60 font-medium"}`}
                  >
                    <p className={`text-sm ${n.read ? "" : "font-semibold"}`}>{n.message}</p>
                    <p className="text-xs text-muted-foreground">{new Date(n.created_at).toLocaleString()}</p>
                  </button>
                ))
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            onClick={fetchOrders}
            variant="outline"
            size="sm"
            aria-label="Refresh"
            title="Refresh"
            className="h-9 w-9 p-0 border-input bg-card hover:bg-accent"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>

          <ColumnSelector
            iconOnly
            options={isPendingTab(currentTab) ? pendingColumns : historyColumns}
            visible={isPendingTab(currentTab) ? visiblePendingColumns : visibleHistoryColumns}
            onToggle={isPendingTab(currentTab) ? togglePendingColumn : toggleHistoryColumn}
            onSelectAll={isPendingTab(currentTab) ? showAllPendingColumns : showAllHistoryColumns}
            onHideAll={isPendingTab(currentTab) ? hideAllPendingColumns : hideAllHistoryColumns}
            onReset={resetColumns}
          />
          </div>
        </div>

        <FilterChips chips={activeChips} onClearAll={handleClearAllFilters} className="-mt-1" />

        {/* Unified Enterprise DataTable */}
        <div className="flex-1 flex flex-col min-h-0">
          <DataTable
            headers={activeColumns.map((col) => ({
              key: col.key,
              label: col.label,
              minWidth: getColumnMinWidth(col.key),
            }))}
            data={isPendingTab(currentTab) ? pendingOrders : historyPageRows}
            keyExtractor={(order, idx) => order.inventoryId || `${order.orderId}-${order.scanType ?? ""}-${idx}`}
            loading={currentTab === "history" ? processedLoading : false}
            emptyTitle={
              searchTerm
                ? "No orders match your search criteria"
                : isPendingTab(currentTab)
                ? "No pending orders found"
                : "No processed orders found"
            }
            emptyDescription={
              searchTerm ? "Try adjusting your search terms or clearing CRM filters." : undefined
            }
            simpleFooter={isPendingTab(currentTab) && "desktop"}
            currentPage={historyPage}
            itemsPerPage={historyPageSize}
            totalResults={isPendingTab(currentTab) ? undefined : processedTotal}
            totalPages={historyTotalPages}
            onPageChange={setHistoryPage}
            onItemsPerPageChange={(n) => { setHistoryPageSize(n); setHistoryPage(1) }}
            itemsPerPageOptions={[25, 50, 100, 200]}
            renderRow={(order, index) => (
              <TableRow
                key={order.inventoryId || `${order.orderId}-${order.scanType ?? ""}-${index}`}
                className={`transition-colors ${isPendingTab(currentTab) && order.priority === "urgent" ? "bg-destructive/10 hover:bg-destructive/15" : "hover:bg-secondary/50"}`}
              >
                {activeColumns.map((column) => (
                  <TableCell key={column.key} className="px-3.5 py-2 text-xs text-foreground align-middle">
                    {(() => {
                      const content = renderCellContent(order, column.key)
                      return typeof content === "string" ? (
                        <div className="max-w-[280px] truncate" title={content}>
                          {content}
                        </div>
                      ) : (
                        <div>{content}</div>
                      )
                    })()}
                  </TableCell>
                ))}
              </TableRow>
            )}
            renderCard={(order) => (
              <MobileRecordCard
                columns={isPendingTab(currentTab) ? pendingColumns : historyColumns}
                visibleColumns={isPendingTab(currentTab) ? visiblePendingColumns : visibleHistoryColumns}
                record={order}
                renderCellContent={renderCellContent}
                previewCount={6}
                headerKey="companyName"
                pinnedKeys={currentTab === "history" ? ["itemsPacked"] : []}
              />
            )}
          />
        </div>

        {/* Process Dialog — Scan -> Compare -> Preview/Edit -> Submit */}
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          {/* Phones (checked at 360x800): the whole screen, no sideways scroll, action buttons fixed at the bottom. */}
          <DialogContent className="h-dvh max-h-dvh max-w-2xl content-start gap-3 overflow-y-auto overflow-x-hidden border-0 p-3 sm:h-fit sm:max-h-[92dvh] sm:w-[calc(100vw-1rem)] sm:gap-4 sm:border sm:p-6 md:max-w-5xl [&>*]:min-w-0">
            <DialogHeader className="pr-8 text-left">
              <DialogTitle>{dialogStep === "scan" ? "Scan Items" : "Review & Confirm"}</DialogTitle>
              <DialogDescription className="sr-only sm:not-sr-only">
                {dialogStep === "scan"
                  ? "Scan each item's QR label, then enter its qty."
                  : "Check the availability breakdown, edit any qty if needed, then submit."}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-3 sm:space-y-4">
              <p className="break-words text-sm sm:hidden">
                <span className="font-semibold">{selectedOrder?.orderNo}</span> {selectedOrder?.companyName}
              </p>
              <div className="hidden gap-4 sm:grid sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="orderNo">Order No.</Label>
                  <Input id="orderNo" value={selectedOrder?.orderNo || ""} disabled />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="companyName">Company Name</Label>
                  <Input id="companyName" value={selectedOrder?.companyName || ""} disabled />
                </div>
              </div>

              {dialogStep === "scan" && (
                <>
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <Label className="min-w-0 flex-1 leading-snug">
                        {selectedOrder?.scanType === "repeat"
                          ? "Order Items — original qty, packed so far, remaining (recheck the Remaining ones in the warehouse)"
                          : selectedOrder?.scanType === "updated"
                            ? `Quotation changed in ${(selectedOrder?.orderItemSummary || []).filter((it: any) => it.change).length} item(s) — scan these (+ = added, − = reduced)`
                            : "Order Items (reference — what to pull from the warehouse)"}
                      </Label>
                      {selectedOrder?.scanType === "updated" && !hideOrderItems && (
                        <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
                          <span>Show all items</span>
                          <Switch checked={showAllItems} onCheckedChange={setShowAllItems} aria-label="Show all items" />
                        </label>
                      )}
                      <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
                        <span>Hide</span>
                        <Switch
                          checked={hideOrderItems}
                          onCheckedChange={setHideOrderItems}
                          aria-label="Hide order items"
                        />
                      </label>
                    </div>
                    {!hideOrderItems && (() => {
                      const summary: any[] = (selectedOrder?.orderItemSummary || []).filter((it: any) => selectedOrder?.scanType !== "updated" || showAllItems || it.change)
                      const changeBadge = (c?: { delta: number; isNew: boolean }) => c && (<Badge variant="outline" className={c.isNew ? "border-emerald-300 bg-emerald-50 text-emerald-800" : c.delta > 0 ? "border-amber-300 bg-amber-50 text-amber-800" : "border-red-300 bg-red-50 text-red-700"}>{c.isNew ? `New +${c.delta}` : c.delta > 0 ? `+${c.delta}` : `−${-c.delta}`}</Badge>)
                      const freeLabel = stockInfo?.location ? `Free in ${stockInfo.location}` : "Free stock"
                      if (summary.length === 0) {
                        return <p className="rounded-md border p-3 text-center text-sm text-muted-foreground">No items on this order</p>
                      }
                      return (
                        <>
                          {/* Phones: one compact card per item (no sideways scrolling). */}
                          <div className="divide-y rounded-md border md:hidden">
                            {summary.map((it, idx) => (
                              <div key={idx} className="space-y-1.5 p-2.5">
                                <p className="break-words text-sm font-medium">{it.item_name} {changeBadge(it.change)}</p>
                                {it.description && <ClampedText text={it.description} className="text-xs text-muted-foreground" />}
                                <div className="grid grid-cols-4 gap-1.5 text-center">
                                  <div className="rounded bg-muted/50 px-1 py-1">
                                    <p className="text-[10px] leading-tight text-muted-foreground">Original</p>
                                    <p className="text-sm font-semibold">{it.ordered}</p>
                                  </div>
                                  <div className="rounded bg-muted/50 px-1 py-1">
                                    <p className="text-[10px] leading-tight text-muted-foreground">Packed</p>
                                    <p className="text-sm font-semibold">{it.packed}</p>
                                  </div>
                                  <div className={`rounded px-1 py-1 ${it.remaining > 0 ? "bg-amber-100 text-amber-900" : "bg-emerald-100 text-emerald-900"}`}>
                                    <p className="text-[10px] leading-tight opacity-80">Remaining</p>
                                    <p className="text-sm font-semibold">{it.remaining}</p>
                                  </div>
                                  <div className="rounded bg-muted/50 px-1 py-1">
                                    <p className="text-[10px] leading-tight text-muted-foreground">Free</p>
                                    <div className="text-sm font-semibold">{renderFreeStock(it, "compact")}</div>
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                          <div className="hidden overflow-hidden rounded-md border md:block">
                            <Table>
                              <TableHeader className="bg-muted/50">
                                <TableRow>
                                  <TableHead className="font-semibold">Item Name</TableHead>
                                  {selectedOrder?.scanType === "updated" && <TableHead className="font-semibold">Change</TableHead>}
                                  <TableHead className="text-right font-semibold">Original Ordered</TableHead>
                                  <TableHead className="text-right font-semibold">Already Packed</TableHead>
                                  <TableHead className="text-right font-semibold">Remaining</TableHead>
                                  <TableHead className="whitespace-nowrap text-right font-semibold">{freeLabel}</TableHead>
                                  <TableHead className="font-semibold">Description</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {summary.map((it, idx) => (
                                  <TableRow key={idx}>
                                    <TableCell className="whitespace-normal">{it.item_name}</TableCell>
                                    {selectedOrder?.scanType === "updated" && <TableCell>{changeBadge(it.change)}</TableCell>}
                                    <TableCell className="text-right">{it.ordered}</TableCell>
                                    <TableCell className="text-right">{it.packed}</TableCell>
                                    <TableCell className={`text-right font-semibold ${it.remaining > 0 ? "text-amber-700" : "text-emerald-700"}`}>{it.remaining}</TableCell>
                                    <TableCell className="text-right">{renderFreeStock(it, "full")}</TableCell>
                                    <TableCell className="max-w-[260px] text-sm text-muted-foreground">{it.description && <ClampedText text={it.description} />}</TableCell>
                                  </TableRow>
                                ))}
                              </TableBody>
                            </Table>
                          </div>
                        </>
                      )
                    })()}
                  </div>

                  <div className="flex flex-wrap items-start gap-2">
                    <QrScanner
                      continuous
                      autoStart
                      onScan={handleQrScan}
                      onError={setScannerError}
                      stopSignal={itemStopSignal}
                      onActiveChange={(a) => {
                        if (a) setAccessoryStopSignal((n) => n + 1)
                      }}
                    />
                    <Button
                      type="button" 
                      variant="outline" 
                      onClick={() => {
                        setManualEntryMode("item")
                        setManualSearchQuery("")
                        setManualSelectedName("")
                        setManualSelectedItemCode("")
                        setManualHasSerial(false)
                        setManualQty("1")
                        setManualSerials([""])
                      }}
                    >
                      Add Item Manually
                    </Button>
                  </div>
                  {scannerError && <p className="text-sm text-destructive">{scannerError}</p>}

                  {stagedRows.length > 0 && (
                    <div className="space-y-2 rounded-lg border border-primary/40 bg-primary/5 p-3">
                      <Label>Just scanned ({stagedRows.length})</Label>
                      <div className="divide-y rounded-md border bg-background">
                        {stagedRows.map((row, index) => (
                          <div key={itemMatchKey(row.itemName)} className="p-2">
                            <div className="flex items-center gap-2">
                              <div className="min-w-0 flex-1">
                                <p className="break-words text-sm font-medium sm:truncate">{row.itemName}</p>
                                <p className="text-xs text-muted-foreground">
                                  Code: {row.itemCode}
                                  {row.serials.length > 0 ? ` · Qty: ${row.serials.length}` : ""}
                                </p>
                              </div>
                              <Button type="button" size="icon" variant="ghost" className="h-7 w-7" onClick={() => removeStagedRow(index)}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                            {row.serials.length > 0 && (
                              <div className="space-y-1 pl-4 pt-1">
                                {row.serials.map((sn, si) => (
                                  <div key={sn} className="flex items-center gap-2">
                                    <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">Serial: {sn}</p>
                                    <Button type="button" size="icon" variant="ghost" className="h-6 w-6" onClick={() => removeStagedSerial(index, si)}>
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                      <Button type="button" className="w-full" onClick={commitStagedRows}>
                        Add to Scanned List
                      </Button>
                    </div>
                  )}

                  {manualEntryMode === "item" && (
                    <div className="border p-4 rounded-md space-y-4 bg-muted/30">
                      <div className="flex justify-between items-center">
                        <Label className="text-base">Manual Item Entry</Label>
                        <Button type="button" variant="ghost" size="sm" onClick={() => setManualEntryMode(null)}>Cancel</Button>
                      </div>
                      <div className="relative">
                        <Input
                          placeholder="Search item name or code..."
                          value={manualSearchQuery}
                          onChange={(e) => {
                            setManualSearchQuery(e.target.value)
                            setManualSelectedName(e.target.value)
                            setManualSelectedItemCode("")
                          }}
                          onFocus={() => { if (manualSearchResults.length > 0) setManualSearchOpen(true) }}
                          onBlur={() => setTimeout(() => setManualSearchOpen(false), 200)}
                        />
                        {manualSearchOpen && manualSearchResults.length > 0 && (
                          <div className="absolute z-10 w-full mt-1 bg-popover border border-border rounded-md shadow-md max-h-60 overflow-auto">
                            {manualSearchResults.map((res, i) => (
                              <div
                                key={i}
                                className="p-2 hover:bg-accent cursor-pointer text-sm flex justify-between gap-2"
                                onMouseDown={() => {
                                  setManualSearchQuery(res.item_name)
                                  setManualSelectedName(res.item_name)
                                  setManualSelectedItemCode(res.item_code || "")
                                  setManualSearchOpen(false)
                                }}
                              >
                                <span>{res.item_name}</span>
                                {res.item_code && <span className="text-muted-foreground shrink-0">{res.item_code}</span>}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-6">
                        <div className="flex items-center gap-2">
                          <Checkbox 
                            id="hasSerialItem" 
                            checked={manualHasSerial} 
                            onCheckedChange={(c) => {
                              setManualHasSerial(!!c)
                              if (!!c) {
                                const qtyNum = parseInt(manualQty) || 0;
                                setManualSerials(Array.from({ length: Math.max(1, qtyNum) }).map(() => ""))
                              }
                            }} 
                          />
                          <Label htmlFor="hasSerialItem">Enter S-No</Label>
                        </div>
                        <div className="flex items-center gap-2">
                          <Label>Qty:</Label>
                          <Input 
                            type="number" 
                            min="1" 
                            className="w-24" 
                            value={manualQty} 
                            onChange={(e) => {
                              setManualQty(e.target.value)
                              const qtyNum = parseInt(e.target.value) || 0
                              if (qtyNum > 0 && manualHasSerial) {
                                setManualSerials(prev => {
                                  const newSerials = [...prev]
                                  while (newSerials.length < qtyNum) newSerials.push("")
                                  return newSerials.slice(0, qtyNum)
                                })
                              }
                            }}
                          />
                        </div>
                      </div>
                      
                      {manualHasSerial && (
                        <div className="space-y-2 pl-6 border-l-2">
                          <Label className="text-xs text-muted-foreground">Enter S-No for each quantity:</Label>
                          {Array.from({ length: parseInt(manualQty) || 0 }).map((_, i) => (
                            <Input 
                              key={i}
                              placeholder={`S-No ${i + 1}`}
                              value={manualSerials[i] || ""}
                              onChange={(e) => {
                                const newSerials = [...manualSerials]
                                newSerials[i] = e.target.value
                                setManualSerials(newSerials)
                              }}
                              className="h-8 max-w-sm"
                            />
                          ))}
                        </div>
                      )}
                    
                      <Button type="button" onClick={handleAddManualItem}>Add to Scanned List</Button>
                    </div>
                  )}

                  <div className="space-y-2">
                    <Label>Scanned Items ({scanRows.length})</Label>
                    {scanRows.length === 0 ? (
                      <p className="text-sm text-muted-foreground">
                        No items scanned yet. Point the camera at each item&apos;s QR label.
                      </p>
                    ) : (
                      <div className="border rounded-lg divide-y">
                        {scanRows.map((row, index) => (
                          <div key={itemMatchKey(row.itemName)}>
                            <div className="flex items-center gap-2 p-2">
                              <div className="flex-1 min-w-0">
                                <p className="break-words text-sm font-medium sm:truncate">{row.itemName}</p>
                                <p className="text-xs text-muted-foreground">Code: {row.itemCode}</p>
                              </div>
                              <Input
                                type="number"
                                className="w-20 sm:w-24"
                                placeholder="Qty"
                                value={row.qty}
                                onChange={(e) => updateScanRowQty(index, e.target.value)}
                              />
                              <Button type="button" size="icon" variant="ghost" onClick={() => removeScanRow(index)}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                            {row.serials.length > 0 && (
                              <div className="pl-6 pb-2 space-y-1">
                                {row.serials.map((serialNo, serialIndex) => (
                                  <div key={serialNo} className="flex items-center gap-2 pr-2">
                                    <p className="flex-1 min-w-0 text-xs text-muted-foreground truncate">
                                      Serial: {serialNo}
                                    </p>
                                    <Button
                                      type="button"
                                      size="icon"
                                      variant="ghost"
                                      className="h-6 w-6"
                                      onClick={() => removeScanSerial(index, serialIndex)}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2 border-t pt-4">
                    <Label>Accessories (optional)</Label>
                    <p className="text-xs text-muted-foreground">
                      Scan each accessory&apos;s QR label -- these aren&apos;t part of the order&apos;s item list, just a
                      running count carried forward to later stages.
                    </p>
                    <div className="flex flex-wrap items-start gap-2">
                      <QrScanner
                        onScan={handleAccessoryQrScan}
                        onError={setAccessoryScannerError}
                        label="Scan Accessory QR"
                        stopSignal={accessoryStopSignal}
                        onActiveChange={(a) => {
                          if (a) setItemStopSignal((n) => n + 1)
                        }}
                      />
                      <Button 
                        type="button" 
                        variant="outline" 
                        onClick={() => {
                          setManualEntryMode("accessory")
                          setManualSearchQuery("")
                          setManualSelectedName("")
                          setManualSelectedItemCode("")
                          setManualHasSerial(false)
                          setManualQty("1")
                          setManualSerials([""])
                        }}
                      >
                        Add Accessory Manually
                      </Button>
                    </div>
                    {accessoryScannerError && <p className="text-sm text-destructive">{accessoryScannerError}</p>}

                    {manualEntryMode === "accessory" && (
                      <div className="border p-4 rounded-md space-y-4 bg-muted/30">
                        <div className="flex justify-between items-center">
                          <Label className="text-base">Manual Accessory Entry</Label>
                          <Button type="button" variant="ghost" size="sm" onClick={() => setManualEntryMode(null)}>Cancel</Button>
                        </div>
                        <div className="relative">
                          <Input
                            placeholder="Search accessory name or code..."
                            value={manualSearchQuery}
                            onChange={(e) => {
                              setManualSearchQuery(e.target.value)
                              setManualSelectedName(e.target.value)
                              setManualSelectedItemCode("")
                            }}
                            onFocus={() => { if (manualSearchResults.length > 0) setManualSearchOpen(true) }}
                            onBlur={() => setTimeout(() => setManualSearchOpen(false), 200)}
                          />
                          {manualSearchOpen && manualSearchResults.length > 0 && (
                            <div className="absolute z-10 w-full mt-1 bg-popover border border-border rounded-md shadow-md max-h-60 overflow-auto">
                              {manualSearchResults.map((res, i) => (
                                <div
                                  key={i}
                                  className="p-2 hover:bg-accent cursor-pointer text-sm flex justify-between gap-2"
                                  onMouseDown={() => {
                                    setManualSearchQuery(res.item_name)
                                    setManualSelectedName(res.item_name)
                                    setManualSelectedItemCode(res.item_code || "")
                                    setManualSearchOpen(false)
                                  }}
                                >
                                  <span>{res.item_name}</span>
                                  {res.item_code && <span className="text-muted-foreground shrink-0">{res.item_code}</span>}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-4">
                          <div className="flex items-center gap-2">
                            <Label>Qty:</Label>
                            <Input 
                              type="number" 
                              min="1" 
                              className="w-24" 
                              value={manualQty} 
                              onChange={(e) => setManualQty(e.target.value)}
                            />
                          </div>
                        </div>
                        <Button type="button" onClick={handleAddManualItem}>Add to Accessory List</Button>
                      </div>
                    )}

                    <div className="space-y-2">
                      <Label>Scanned Accessories ({accessoryScanRows.length})</Label>
                      {accessoryScanRows.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                          No accessories scanned yet. Point the camera at each accessory&apos;s QR label.
                        </p>
                      ) : (
                        <div className="border rounded-lg divide-y">
                          {accessoryScanRows.map((row, index) => (
                            <div key={itemMatchKey(row.itemName)} className="flex items-center gap-2 p-2">
                              <div className="flex-1 min-w-0">
                                <p className="break-words text-sm font-medium sm:truncate">{row.itemName}</p>
                                <p className="text-xs text-muted-foreground">Code: {row.itemCode}</p>
                              </div>
                              <Input
                                type="number"
                                className="w-20 sm:w-24"
                                placeholder="Qty"
                                value={row.qty}
                                onChange={(e) => updateAccessoryQty(index, e.target.value)}
                              />
                              <Button type="button" size="icon" variant="ghost" onClick={() => removeAccessoryRow(index)}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="sticky -bottom-3 z-20 -mx-3 -mb-3 flex gap-2 border-t bg-background p-3 max-sm:[&>button]:flex-1 max-sm:[&>button]:px-2 sm:static sm:m-0 sm:justify-end sm:border-0 sm:p-0">
                    <Button variant="outline" onClick={() => setIsDialogOpen(false)}>
                      Cancel
                    </Button>
                    {scanRows.length === 0 && (
                      // Zero stock: skips scanning; the preview step shows "Not Available" and Submit raises the indent for the full qty.
                      <Button variant="outline" onClick={handleCompare}>Nothing in stock</Button>
                    )}
                    <Button onClick={handleCompare} disabled={scanRows.length === 0} className="gap-2">
                      <ArrowLeftRight className="h-4 w-4" />
                      Compare
                    </Button>
                  </div>
                </>
              )}

              {dialogStep === "preview" && (
                <>
                  <div className="flex justify-end">
                    <ScannedItemListPdfButton
                      companyName={selectedOrder?.companyName}
                      quotationNo={selectedOrder?.quotationNo}
                      createdBy={currentUser?.fullName || currentUser?.username}
                      items={compareItems.map((it) => ({ itemCode: it.itemCode, itemName: it.itemName, qty: it.scannedQty }))}
                      disabled={!compareItems.some((it) => it.scannedQty > 0)}
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <Label className="mb-0">Result:</Label>
                    <Badge
                      variant={
                        computedStatus === "Available" ? "default" : computedStatus === "Not Available" ? "destructive" : "secondary"
                      }
                    >
                      {computedStatus}
                    </Badge>
                  </div>

                  <div className="border rounded-lg overflow-x-auto max-sm:[&_td]:whitespace-normal max-sm:[&_td]:px-1.5 max-sm:[&_th]:px-1.5 max-sm:[&_th]:text-xs">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Item</TableHead>
                          <TableHead className="text-right">Ordered</TableHead>
                          <TableHead className="text-right sm:w-28">Scanned</TableHead>
                          <TableHead className="text-right">Shortage</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {compareItems.map((it, index) => (
                          <Fragment key={it.itemCode || it.itemName}>
                          <TableRow>
                            <TableCell>
                              <p className="font-medium">{it.itemName}</p>
                              <p className="text-xs text-muted-foreground">{it.itemCode || "no code"}</p>
                              {it.srnRequired ? (
                                <Badge variant="outline" className="mt-1 border-warning/40 bg-warning/10 text-warning-foreground">SRN required</Badge>
                              ) : (
                                <label className="mt-1 flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                                  <Checkbox
                                    checked={!!it.wantSerials}
                                    onCheckedChange={(c) => setCompareItems((prev) => prev.map((x, i) => (i === index ? { ...x, wantSerials: c === true } : x)))}
                                  />
                                  Add serials
                                </label>
                              )}
                              {it.releasedStockAvailable && it.releasedStockAvailable.length > 0 && (
                                <p className="text-xs text-primary mt-1">
                                  {it.releasedStockAvailable.reduce((s, r) => s + r.qty, 0)} unit(s) released from
                                  order(s) {it.releasedStockAvailable.map((r) => r.fromOrderNo).filter(Boolean).join(", ")} — may be usable for this order.
                                </p>
                              )}
                            </TableCell>
                            <TableCell className="text-right">{it.orderedQty}</TableCell>
                            <TableCell className="text-right">
                              <Input
                                type="number"
                                className="w-16 px-2 ml-auto text-right sm:w-20 sm:px-3"
                                value={it.scannedQty}
                                onChange={(e) => updateCompareItemQty(index, e.target.value)}
                              />
                            </TableCell>
                            <TableCell className="text-right">
                              {it.shortageQty > 0 ? (
                                <Badge variant="destructive">{it.shortageQty}</Badge>
                              ) : (
                                "0"
                              )}
                            </TableCell>
                          </TableRow>
                          {(it.srnRequired || it.wantSerials) && it.scannedQty > 0 && (
                            <TableRow className="bg-muted/30">
                              <TableCell colSpan={4} className="space-y-2 py-2">
                                <p className="text-xs text-muted-foreground">
                                  Serial no. of each unit — type it or scan it in the Scan step.{" "}
                                  {serialProblem(it) && <span className="font-medium text-destructive">{serialProblem(it)}</span>}
                                </p>
                                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                                  {Array.from({ length: it.scannedQty }, (_, pos) => (
                                    <Input
                                      key={pos}
                                      className="h-8 text-xs"
                                      placeholder={`${pos + 1}. ${SRN_PLACEHOLDER}`}
                                      value={it.serials[pos] || ""}
                                      onChange={(e) => setSerialAt(index, pos, e.target.value)}
                                    />
                                  ))}
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                          {it.shortageQty > 0 && !it.shortageLedgerId && (() => {
                            const row = stockInfo?.available ? stockInfo.byName[itemMatchKey(it.itemName)] : undefined
                            const maxTransfer = transferableQty(it)
                            return (
                              <TableRow className="bg-muted/30">
                                <TableCell colSpan={4} className="py-2 text-xs">
                                  {maxTransfer > 0 && row ? (
                                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                      <span className="text-muted-foreground">
                                        Free in other godowns: {row.elsewhere.map((e) => `${e.label} (${e.availableQty})`).join(", ")}
                                      </span>
                                      <span className="flex items-center gap-1">
                                        Cover by Stock Transfer:
                                        <Input
                                          type="number"
                                          min={0}
                                          max={maxTransfer}
                                          className="h-7 w-16 text-right"
                                          value={it.transferQty}
                                          onChange={(e) => updateTransferQty(index, e.target.value)}
                                        />
                                        <span className="text-muted-foreground">(max {maxTransfer})</span>
                                      </span>
                                      <span className="font-medium">
                                        {it.shortageQty - it.transferQty > 0
                                          ? `${it.shortageQty - it.transferQty} → Indent`
                                          : "nothing left for Indent"}
                                      </span>
                                    </div>
                                  ) : (
                                    <span className="text-muted-foreground">
                                      {stockInfo?.available
                                        ? "Not free in any other godown — the whole shortage goes to Indent."
                                        : "Stock elsewhere unknown — the whole shortage goes to Indent."}
                                    </span>
                                  )}
                                </TableCell>
                              </TableRow>
                            )
                          })()}
                          </Fragment>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  {transferPlans().length > 0 && (
                    <div className="rounded-md border border-warning/40 bg-warning/10 p-3 space-y-2">
                      <p className="text-xs text-foreground">
                        Stock is being moved in from other godowns. Create the transfer in IMS (form opens pre-filled), then submit here —
                        the transferred qty stays in this Pending list so you can scan it once it arrives.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {transferPlans().map((plan) => (
                          <Button key={plan.from} size="sm" variant="outline" onClick={() => openStockTransfer(plan)}>
                            <ArrowLeftRight className="h-4 w-4 mr-2" />
                            Create Stock Transfer from {plan.label} ({plan.items.reduce((sum, i) => sum + i.qty, 0)} unit(s))
                          </Button>
                        ))}
                      </div>
                    </div>
                  )}
                  {compareItems.some((it) => it.shortageQty > 0) && (
                    <p className="text-xs text-muted-foreground">
                      {selectedOrder?.scanType === "repeat"
                        ? "Shortage qty stays here in Packing List's own Pending (this order's indent was already raised once, it isn't raised again)."
                        : selectedOrder?.scanType === "updated"
                          ? "Shortage qty for a brand-new item goes to Indent Creation's Pending tab; shortage on an item that already had an indent before goes straight back into Packing List's own Pending instead."
                          : "Shortage qty will go to Indent Creation's Pending tab, where its details get filled in and an indent gets raised."}{" "}
                      Available qty goes to Pre-Invoice pending under the same order number.
                    </p>
                  )}

                  {selectedOrder?.orderLocation ? (
                    <div className="flex items-center gap-2 text-sm">
                      <span className="text-muted-foreground">Packing from:</span>
                      <Badge variant="outline">{selectedOrder.orderLocation}</Badge>
                    </div>
                  ) : subGodownOptions.length > 0 && (
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-muted-foreground whitespace-nowrap">Godown (CG only):</span>
                      <Select value={subGodown || "NONE"} onValueChange={(v) => setSubGodown(v === "NONE" ? "" : v)}>
                        <SelectTrigger className="w-48">
                          <SelectValue placeholder="Not applicable" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="NONE">Not applicable</SelectItem>
                          {subGodownOptions.map((g) => (
                            <SelectItem key={g} value={g}>{g}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}

                  <div className="sticky -bottom-3 z-20 -mx-3 -mb-3 flex gap-2 border-t bg-background p-3 max-sm:[&>button]:flex-1 max-sm:[&>button]:px-2 sm:static sm:m-0 sm:justify-end sm:border-0 sm:p-0">
                    <Button variant="outline" onClick={() => setDialogStep("scan")} className="gap-2">
                      <ScanLine className="h-4 w-4" />
                      Back to Scan
                    </Button>
                    <Button variant="outline" onClick={() => setIsDialogOpen(false)}>
                      Cancel
                    </Button>
                    <Button onClick={handleSubmit} disabled={isSubmitting || serialIssues.length > 0}>
                      {isSubmitting ? (
                        <>
                          <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                          Processing...
                        </>
                      ) : (
                        "Submit"
                      )}
                    </Button>
                  </div>
                </>
              )}
            </div>
          </DialogContent>
        </Dialog>

        {/* History Edit Dialog: applies the CRM's edit request; read-only without one */}
        <Dialog open={!!editWave} onOpenChange={(open) => !open && setEditWave(null)}>
          <DialogContent className="w-[calc(100vw-1rem)] max-w-2xl max-h-[85dvh] flex flex-col overflow-hidden p-4 sm:p-6">
            <DialogHeader>
              <DialogTitle>Edit Packing List — {editWave?.orderNo}</DialogTitle>
              <DialogDescription>
                {editWave?.editRequest
                  ? `Requested by ${editWave.editRequest.requested_by || "CRM"} on ${formatDateTime(editWave.editRequest.requested_at)}. Highlighted items can be changed; cut units go to released stock, raised units are taken from it.`
                  : "CRM has not requested an edit for this Packing List, so the qty can't be changed."}
              </DialogDescription>
            </DialogHeader>
            <div className="flex-1 overflow-y-auto border rounded-md">
              <Table containerClassName="overflow-visible">
                <TableHeader className="sticky top-0 bg-background z-10">
                  <TableRow>
                    <TableHead>Item</TableHead>
                    <TableHead className="text-right">Ordered</TableHead>
                    <TableHead className="text-right w-28">Scanned</TableHead>
                    <TableHead className="text-right">Shortage</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(editWave?.inventoryItems || []).flatMap((it: any) => {
                    const req = requestedItem(editWave, it.item_name)
                    const ordered = Number(it.ordered_qty) || 0
                    const was = Number(it.scanned_qty) || 0
                    const scanned = Number(editScanned[it.item_name]) || 0
                    const cap = Math.max(ordered, Number(req?.to_qty) || 0) // a reverted cut may go back above ordered (server re-checks)
                    const invalid = scanned < 0 || scanned > cap || !Number.isInteger(scanned)
                    const serials: string[] = it.serials || []
                    // Units without a serial go first; each other cut unit must name its serial.
                    const need = Math.max(0, was - scanned - Math.max(0, was - serials.length))
                    const picked = removedSerials[it.item_name] || []
                    const toggle = (sn: string) =>
                      setRemovedSerials((p) => ({ ...p, [it.item_name]: picked.includes(sn) ? picked.filter((x) => x !== sn) : [...picked, sn] }))
                    return [
                      <TableRow key={it.item_name} className={req ? "bg-amber-50" : ""}>
                        <TableCell className="whitespace-normal">
                          {it.item_name}
                          {req && (
                            <p className="text-xs text-muted-foreground">
                              CRM: {req.from_qty} → {req.to_qty} · {req.reason}
                            </p>
                          )}
                        </TableCell>
                        <TableCell className="text-right">{ordered}</TableCell>
                        <TableCell className="text-right">
                          <Input
                            type="number"
                            min={0}
                            max={cap}
                            disabled={!req}
                            className={`w-20 ml-auto text-right ${invalid ? "border-destructive text-destructive" : ""}`}
                            value={editScanned[it.item_name] ?? ""}
                            onChange={(e) => setEditScanned((prev) => ({ ...prev, [it.item_name]: e.target.value }))}
                          />
                        </TableCell>
                        <TableCell className="text-right">{Math.max(ordered - scanned, 0)}</TableCell>
                      </TableRow>,
                      ...(req && scanned > was
                        ? [
                            <TableRow key={`${it.item_name}-add`} className="bg-amber-50">
                              <TableCell colSpan={4} className="whitespace-normal space-y-2">
                                <p className="text-xs font-medium">
                                  Serial of each unit being added ({scanned - was}){it.srn_required ? " — required" : " — optional"}{" "}
                                  {addedProblem(it) && <span className="text-destructive">{addedProblem(it)}</span>}
                                </p>
                                <QrScanner
                                  continuous
                                  label="Scan serial"
                                  onError={(m) => toast({ title: "Scan failed", description: m, variant: "destructive" })}
                                  onScan={(raw) => {
                                    const sn = scannedSerial(raw, it.item_name)
                                    if (!sn) return toast({ title: "Wrong item", description: "That label belongs to a different item.", variant: "destructive" })
                                    setAddedSerials((p) => {
                                      const list = Array.from({ length: scanned - was }, (_, k) => p[it.item_name]?.[k] || "")
                                      const slot = list.findIndex((x) => !x.trim())
                                      if (list.some((x) => x.trim().toLowerCase() === sn.toLowerCase()) || slot < 0) return p
                                      list[slot] = sn
                                      return { ...p, [it.item_name]: list }
                                    })
                                  }}
                                />
                                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                  {Array.from({ length: scanned - was }, (_, pos) => (
                                    <Input
                                      key={pos}
                                      className="h-8 text-xs"
                                      placeholder={`${pos + 1}. ${SRN_PLACEHOLDER}`}
                                      value={addedSerials[it.item_name]?.[pos] || ""}
                                      onChange={(e) =>
                                        setAddedSerials((p) => {
                                          const list = Array.from({ length: scanned - was }, (_, k) => p[it.item_name]?.[k] || "")
                                          list[pos] = e.target.value
                                          return { ...p, [it.item_name]: list }
                                        })
                                      }
                                    />
                                  ))}
                                </div>
                              </TableCell>
                            </TableRow>,
                          ]
                        : []),
                      ...(req && need > 0
                        ? [
                            <TableRow key={`${it.item_name}-sn`} className="bg-amber-50">
                              <TableCell colSpan={4} className="whitespace-normal space-y-2">
                                <p className="text-xs font-medium">
                                  Scan or type the serial of each unit being removed ({picked.length}/{need})
                                </p>
                                <QrScanner
                                  continuous
                                  label="Scan serial"
                                  onError={(m) => toast({ title: "Scan failed", description: m, variant: "destructive" })}
                                  onScan={(raw) => {
                                    const key = (scannedSerial(raw, it.item_name) || "").toLowerCase()
                                    const sn = serials.find((x) => x.toLowerCase() === key)
                                    if (!sn) return toast({ title: "Unknown serial", description: "That serial is not in this Packing List.", variant: "destructive" })
                                    setRemovedSerials((p) => (p[it.item_name] || []).includes(sn) ? p : { ...p, [it.item_name]: [...(p[it.item_name] || []), sn] })
                                  }}
                                />
                                <Input
                                  placeholder="Serial, then Enter"
                                  className="h-8"
                                  value={serialInput[it.item_name] || ""}
                                  onChange={(e) => setSerialInput((p) => ({ ...p, [it.item_name]: e.target.value }))}
                                  onKeyDown={(e) => {
                                    if (e.key !== "Enter") return
                                    e.preventDefault()
                                    const sn = serials.find((x) => x.toLowerCase() === (serialInput[it.item_name] || "").trim().toLowerCase())
                                    if (!sn) return toast({ title: "Unknown serial", description: "That serial is not in this Packing List.", variant: "destructive" })
                                    if (!picked.includes(sn)) toggle(sn)
                                    setSerialInput((p) => ({ ...p, [it.item_name]: "" }))
                                  }}
                                />
                                <div className="flex flex-wrap gap-1.5">
                                  {serials.map((sn) => (
                                    <Badge key={sn} variant={picked.includes(sn) ? "destructive" : "outline"} className="cursor-pointer" onClick={() => toggle(sn)}>
                                      {sn}
                                    </Badge>
                                  ))}
                                </div>
                              </TableCell>
                            </TableRow>,
                          ]
                        : []),
                    ]
                  })}
                </TableBody>
              </Table>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditWave(null)}>
                Cancel
              </Button>
              <Button onClick={handleSaveHistoryEdit} disabled={isSubmitting || !editWave?.editRequest || editBlocked}>
                {isSubmitting ? "Updating..." : "Update"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>

        {/* Notification detail — what changed in that History edit */}
        <Dialog open={!!openNotification} onOpenChange={(open) => !open && setOpenNotification(null)}>
          <DialogContent className="w-[calc(100vw-1rem)] max-w-2xl max-h-[85dvh] flex flex-col overflow-hidden p-4 sm:p-6">
            <DialogHeader>
              <DialogTitle className="pr-6 text-base sm:text-lg">{openNotification?.order_no} — {openNotification?.kind === "edit_request" ? "CRM edit request" : "Packing List changes"}</DialogTitle>
              <DialogDescription className="text-xs sm:text-sm">
                {openNotification?.crm_name ? `CRM: ${openNotification.crm_name} · ` : ""}
                {openNotification?.kind === "edit_request" ? "Requested" : "Edited"} by {openNotification?.created_by || "—"} ·{" "}
                {openNotification ? new Date(openNotification.created_at).toLocaleString() : ""}
              </DialogDescription>
            </DialogHeader>
            <div className="flex-1 overflow-y-auto border rounded-md">
              <Table containerClassName="overflow-visible">
                <TableHeader className="sticky top-0 bg-background z-10">
                  <TableRow>
                    <TableHead className="h-9 px-2 text-xs sm:px-4 sm:text-sm">Item</TableHead>
                    <TableHead className="h-9 w-14 px-1.5 text-right text-[11px] leading-tight whitespace-normal sm:w-auto sm:px-4 sm:text-sm sm:whitespace-nowrap">{openNotification?.kind === "edit_request" ? "Current" : "Prev. Packed"}</TableHead>
                    <TableHead className="h-9 w-14 px-1.5 text-right text-[11px] leading-tight whitespace-normal sm:w-auto sm:px-4 sm:text-sm sm:whitespace-nowrap">{openNotification?.kind === "edit_request" ? "Requested" : "Curr. Packed"}</TableHead>
                    <TableHead className="h-9 w-14 px-1.5 text-right text-[11px] leading-tight whitespace-normal sm:w-auto sm:px-4 sm:text-sm sm:whitespace-nowrap">{openNotification?.kind === "edit_request" ? "Reason" : "Net Shortage"}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(openNotification?.changes || []).map((c: any) => (
                    <TableRow key={c.item_name}>
                      <TableCell className="whitespace-normal break-words px-2 py-2 text-xs sm:px-4 sm:text-sm">{c.item_name}</TableCell>
                      <TableCell className="px-1.5 py-2 text-right text-xs sm:px-4 sm:text-sm">{c.scanned_before}</TableCell>
                      <TableCell className="px-1.5 py-2 text-right text-xs font-semibold sm:px-4 sm:text-sm">{c.scanned_after}</TableCell>
                      <TableCell className="px-1.5 py-2 text-right text-xs font-semibold sm:px-4 sm:text-sm">{openNotification?.kind === "edit_request" ? c.reason : c.shortage_after}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="flex justify-end gap-2">
              {openNotification?.kind === "edit_request" && (
                <Button variant="outline" onClick={() => openRequestedWave(openNotification)}>
                  Click to View
                </Button>
              )}
              <Button onClick={() => setOpenNotification(null)}>Close</Button>
            </div>
          </DialogContent>
        </Dialog>

        {/* Item List Dialog */}
        <Dialog open={!!packedDialogOrder} onOpenChange={(open) => !open && setPackedDialogOrder(null)}>
          <DialogContent className="max-w-lg max-h-[85vh] flex flex-col overflow-hidden">
            <DialogHeader>
              <div className="flex items-center justify-between gap-2 pr-6">
                <DialogTitle>Items Packed</DialogTitle>
                <ScannedItemListPdfButton
                  companyName={packedDialogOrder?.companyName}
                  quotationNo={packedDialogOrder?.quotationNo}
                  createdBy={packedDialogOrder?.createdBy}
                  items={packedItems}
                  disabled={packedItems.length === 0}
                />
              </div>
            </DialogHeader>
            <div className="flex-1 overflow-y-auto border rounded-md">
            <Table containerClassName="overflow-visible">
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  <TableHead className="w-12">#</TableHead>
                  <TableHead>Item Name</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {packedItems.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={3} className="text-center text-muted-foreground">
                      No items packed
                    </TableCell>
                  </TableRow>
                ) : (
                  packedItems.map((item, idx) => (
                    <TableRow key={idx}>
                      <TableCell className="text-muted-foreground">{idx + 1}</TableCell>
                      <TableCell>{item.itemName}</TableCell>
                      <TableCell className="text-right">{item.qty}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            </div>
            <div className="flex justify-end">
              <Button onClick={() => setPackedDialogOrder(null)}>Close</Button>
            </div>
          </DialogContent>
        </Dialog>

        <Dialog open={itemListDialogOpen} onOpenChange={setItemListDialogOpen}>
          <DialogContent className="max-w-lg max-h-[85vh] flex flex-col overflow-hidden">
            <DialogHeader>
              <DialogTitle>Item List</DialogTitle>
            </DialogHeader>
            <div className="flex-1 overflow-y-auto border rounded-md">
            <Table containerClassName="overflow-visible">
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  <TableHead className="w-12">#</TableHead>
                  <TableHead>Item Name</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead>Description</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {itemListDialogItems.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="text-center text-muted-foreground">
                      No items
                    </TableCell>
                  </TableRow>
                ) : (
                  itemListDialogItems.map((item: any, idx: number) => (
                    <TableRow key={idx}>
                      <TableCell className="text-muted-foreground">{idx + 1}</TableCell>
                      <TableCell>{item.item_name}</TableCell>
                      <TableCell className="text-right">{item.quantity}</TableCell>
                      <TableCell className="text-sm text-muted-foreground whitespace-pre-wrap">{item.description || ""}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            </div>
            <div className="flex justify-end">
              <Button onClick={() => setItemListDialogOpen(false)}>Close</Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </MainLayout>
  )
}
