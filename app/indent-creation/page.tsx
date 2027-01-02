"use client"

import { useState, useEffect, useMemo } from "react"
import { MainLayout } from "@/components/layout/main-layout"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Checkbox } from "@/components/ui/checkbox"
import { RefreshCw, Eye, Download } from "lucide-react"
import { useServerHistory } from "@/hooks/use-server-history"
import { useColumnPrefs } from "@/hooks/use-column-prefs"
import { stageDeepLink } from "@/lib/deep-link"
import { toast } from "sonner"
import { useAuth } from "@/components/auth-provider"
import { mapIndentCreationRowToUI } from "@/lib/otp-utils"
import { filterByAccess, crmNameOptionsFrom } from "@/lib/access"
import { MobileRecordCard } from "@/components/mobile-record-card"
import { StatusTabs, ColumnSelector, FilterSearch, FilterChips, DataTable, StatusBadge, StageFiltersDialog, useConfirmDialog, useStageFilters } from "@/components/shared"
import { plannedActualFirst } from "@/lib/stage-columns"
import { indentCreationFor, nameKey } from "@/lib/packed-qty"
import { csvCell, downloadCsv } from "@/lib/csv"
import { INDENT_WAREHOUSES, indentWarehouseFor } from "@/lib/locations"

// Base columns shared across all 3 tabs.
const baseColumns = [
  { key: "planned", label: "Planned", searchable: true },
  { key: "timestamp", label: "Order Received", searchable: true },
  { key: "orderNo", label: "Order No.", searchable: true },
  { key: "quotationNo", label: "Quotation No.", searchable: true },
  { key: "companyName", label: "Company Name", searchable: true },
  { key: "crmName", label: "CRM Name", searchable: true },
  { key: "contactPersonName", label: "Contact Person Name", searchable: true },
  { key: "contactNumber", label: "Contact Number", searchable: true },
  { key: "itemList", label: "Item List", searchable: false },
  { key: "accessories", label: "Accessories", searchable: true },
]

// The process-form's own captured fields (shown read-only from the Material
// Received tab onward).
const indentFieldColumns = [
  { key: "indentCreationFor", label: "Indent Creation For", searchable: true },
  { key: "createdBy", label: "Created By", searchable: true },
  { key: "warehouseLocation", label: "Warehouse Location", searchable: true },
  { key: "receivingLeadTime", label: "Receiving Lead Time", searchable: false },
  { key: "inventoryPhoto", label: "Inventory Photo", searchable: false },
  { key: "remarks", label: "Remarks", searchable: true },
  { key: "indentCreatedAt", label: "Indent Created At", searchable: true },
  { key: "pfmsIndentNos", label: "Indent No.", searchable: true },
]

const pendingColumns = [{ key: "actions", label: "Actions", searchable: false }, ...baseColumns]

const materialReceivedColumns = [
  { key: "actionsMR", label: "Actions", searchable: false },
  ...baseColumns,
  ...indentFieldColumns,
]

const historyColumns = plannedActualFirst([
  ...baseColumns,
  ...indentFieldColumns,
  { key: "materialReceived", label: "Material Received", searchable: true },
  { key: "materialReceivedBy", label: "Received By", searchable: true },
  { key: "actual", label: "Actual", searchable: true },
])

const TAB_COLUMNS = { pending: pendingColumns, "material-received": materialReceivedColumns, history: historyColumns }
const DEFAULT_HIDDEN_COLUMNS = new Set(["timestamp"])

// An item's POs out of po-status rows.
const posFor = (rows: any[] | null | undefined, item: any) => (rows || []).filter((a) => nameKey(a.item_name) === nameKey(item.item_name))

const allPending = (order: any): Record<string, string> => Object.fromEntries(order.rawItems.map((it: any) => [it.item_name, String(it.qty)]))
// Same rule as otp_receive_indent_qty (Database/118): a whole number, never more than what is pending.
const qtyOk = (v: string, pending: number) => Number(v) > 0 && Number(v) <= pending && (Number.isInteger(Number(v)) || Number(v) === pending)

function PoStage({ status }: { status: any }) {
  if (!status) return <span className="text-muted-foreground">-</span>
  const qty = status.receivedQty || status.liftedQty
  return (
    <StatusBadge tone={status.stage === "Material Received" ? "success" : /Cancelled|Rejected/.test(status.stage) ? "danger" : "info"}>
      {status.stage}{qty > 0 ? ` ${qty}` : ""}
    </StatusBadge>
  )
}

export default function IndentCreationPage() {
  const [pendingOrders, setPendingOrders] = useState<any[]>([])
  const [materialReceivedOrders, setMaterialReceivedOrders] = useState<any[]>([])
  const [historyPage, setHistoryPage] = useState(1)
  const [historyPageSize, setHistoryPageSize] = useState(50)
  const [loading, setLoading] = useState(true)
  const [materialReceivedLoading, setMaterialReceivedLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Pending tab — Indent Creation process form
  const [selectedOrder, setSelectedOrder] = useState<any>(null)
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  // Item qty shown in the form (indent items, by name). Hidden by default, like Packing List's order items.
  const [formQty, setFormQty] = useState<Record<string, string>>({})
  const [hideItems, setHideItems] = useState(true)
  const [warehouseLocationValue, setWarehouseLocationValue] = useState("")
  const [receivingLeadTime, setReceivingLeadTime] = useState("")
  const [inventoryPhotoFile, setInventoryPhotoFile] = useState<File | null>(null)
  const [remarks, setRemarks] = useState("")

  // Material Received tab
  const [selectedMROrder, setSelectedMROrder] = useState<any>(null)
  const [isMRDialogOpen, setIsMRDialogOpen] = useState(false)
  const [receivedQty, setReceivedQty] = useState<Record<string, string>>({}) // ticked item name -> received qty as typed
  const [exporting, setExporting] = useState(false)

  const [indentNosDialog, setIndentNosDialog] = useState<{ orderNo: string; nos: string[] } | null>(null)
  const [itemListDialogOpen, setItemListDialogOpen] = useState(false)
  const [itemListDialogItems, setItemListDialogItems] = useState<any[]>([])
  // POs PFMS linked to the open row's items + live PFMS stage (null = loading / not applicable).
  const [poStatus, setPoStatus] = useState<{ indentId: string; rows: any[] | null; error: string | null } | null>(null)
  const [searchTerm, setSearchTerm] = useState("")
  const [currentTab, setCurrentTab] = useState("pending")
  const [isSubmitting, setIsSubmitting] = useState(false)
  // The process form re-opened on a Material Receiving row whose PFMS indent failed.
  const [isRetry, setIsRetry] = useState(false)
  // Indents whose PFMS call is running in the background (no Retry offered meanwhile).
  const [pfmsSending, setPfmsSending] = useState<Set<string>>(new Set())

  const { user: currentUser } = useAuth()
  const filters = useStageFilters(currentUser, currentTab === "history")
  const columns = useColumnPrefs("indent-creation", TAB_COLUMNS, currentTab, DEFAULT_HIDDEN_COLUMNS, currentUser?.id)

  // History: one server page per request (search / CRM / access rules run in SQL).
  const history = useServerHistory({
    url: "/api/otp-supabase/indent-creation?status=history",
    map: mapIndentCreationRowToUI,
    active: currentTab === "history",
    page: historyPage,
    pageSize: historyPageSize,
    search: searchTerm,
    crmName: filters.historyCrm,
  })
  const historyOrders = history.rows
  const historyTotal = history.total
  const historyLoading = history.loading
  const fetchHistoryOrders = history.reload
  const { askConfirm, confirmDialog } = useConfirmDialog()

  const fetchPendingOrders = async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await fetch("/api/otp-supabase/indent-creation?status=pending")
      const result = await response.json()
      if (result.success && Array.isArray(result.data)) {
        setPendingOrders(result.data.map(mapIndentCreationRowToUI))
      } else {
        setPendingOrders([])
      }
    } catch (err: any) {
      console.error("Error fetching indent-creation pending queue:", err)
      setError(err.message)
      setPendingOrders([])
    } finally {
      setLoading(false)
    }
  }

  const fetchMaterialReceivedOrders = async () => {
    setMaterialReceivedLoading(true)
    try {
      const response = await fetch("/api/otp-supabase/indent-creation?status=material-received")
      const result = await response.json()
      if (result.success && Array.isArray(result.data)) {
        setMaterialReceivedOrders(result.data.map(mapIndentCreationRowToUI))
      } else {
        setMaterialReceivedOrders([])
      }
    } catch (err) {
      console.error("Error fetching indent-creation material-received queue:", err)
      setMaterialReceivedOrders([])
    } finally {
      setMaterialReceivedLoading(false)
    }
  }

  useEffect(() => {
    // Read here, not in useState: during an in-app navigation the first render still sees the previous page's URL.
    const link = stageDeepLink()
    setSearchTerm(link.q)
    setCurrentTab(link.tab || "pending")
    filters.set({ due: link.due, crms: link.crms, locations: link.locations })
    fetchPendingOrders()
    fetchMaterialReceivedOrders()
  }, [])

  const [filteredPendingOrders, filteredMaterialReceivedOrders] = useMemo(() => {
    const term = searchTerm.toLowerCase()
    return ([[pendingOrders, pendingColumns], [materialReceivedOrders, materialReceivedColumns]] as const).map(([rows, cols]) =>
      filterByAccess(rows, currentUser)
        .filter((order) => filters.matches(order) && (!term || cols.some((col) => col.searchable && String(order[col.key] || "").toLowerCase().includes(term))))
        .sort((a, b) => Number(b.priority === "urgent") - Number(a.priority === "urgent")) // Urgent first, stable
    )
  }, [pendingOrders, materialReceivedOrders, searchTerm, filters.matches, currentUser])

  // Already filtered and paged by the server.
  const filteredHistoryOrders = historyOrders

  // Any filter/search change can shrink the list under the current page.
  useEffect(() => { setHistoryPage(1) }, [searchTerm, filters.historyCrm])

  const historyPageRows = historyOrders

  // The qty currently typed in the form, and what that makes the indent: Full-Order or Partial.
  const formItems = Object.entries(formQty).map(([item_name, qty]) => ({ item_name, qty: Number(qty) || 0 }))
  const allFormZero = formItems.length > 0 && formItems.every((it) => it.qty <= 0)
  const creationFor = isRetry ? selectedOrder?.indentCreationFor || "" : selectedOrder ? indentCreationFor(selectedOrder.orderItemsRaw, formItems.filter((it) => it.qty > 0)) : ""

  const handleProcess = (order: any) => {
    setIsRetry(false)
    setSelectedOrder(order)
    setFormQty(Object.fromEntries((order.rawItems || []).map((it: any) => [it.item_name, String(it.qty ?? 0)])))
    setHideItems(true)
    setWarehouseLocationValue(indentWarehouseFor(order.orderLocation))
    setReceivingLeadTime("")
    setInventoryPhotoFile(null)
    setRemarks("")
    setIsDialogOpen(true)
  }

  // Same form, prefilled with what was saved on the first submit; submitting only re-sends to PFMS.
  const handleRetry = (order: any) => {
    setIsRetry(true)
    setSelectedOrder(order)
    setFormQty(Object.fromEntries((order.rawItems || []).map((it: any) => [it.item_name, String(it.qty ?? 0)])))
    setHideItems(true)
    setWarehouseLocationValue(order.warehouseLocation || "")
    setReceivingLeadTime(String(order.receivingLeadTime ?? ""))
    setInventoryPhotoFile(null)
    setRemarks(order.remarks || "")
    setIsDialogOpen(true)
  }

  const handleProcessMR = (order: any) => {
    setSelectedMROrder(order)
    setReceivedQty(order.rawItems.length === 1 ? allPending(order) : {})
    setIsMRDialogOpen(true)
    loadPoStatus(order.indentId)
  }

  const loadPoStatus = async (indentId: string) => {
    setPoStatus({ indentId, rows: null, error: null })
    // A slow answer must not land on another row opened meanwhile.
    const show = (next: NonNullable<typeof poStatus>) => setPoStatus((cur) => (cur?.indentId === indentId ? next : cur))
    try {
      const res = await fetch(`/api/otp-supabase/indent-creation/po-status?indentId=${indentId}`)
      const json = await res.json()
      if (!json.success) throw new Error(json.error || "Could not load PO status")
      show({ indentId, rows: json.data, error: json.statusError })
    } catch (err: any) {
      show({ indentId, rows: [], error: err.message })
    }
  }

  const handleViewItemList = (order: any) => {
    setItemListDialogItems(order.rawItems || [])
    setItemListDialogOpen(true)
    // POs only exist once the indent has gone to PFMS (Material Receiving / History).
    if (order.indentCreatedAt) loadPoStatus(order.indentId || order.id)
    else setPoStatus(null)
  }

  // Submits the Indent Creation process form — moves the row from Pending
  // to the Material Received tab (also raises the indent, best-effort, on
  // the PFMS side — see lib/pfms.ts).
  const handleSubmit = async () => {
    if (!selectedOrder) return

    if (allFormZero) {
      toast.error("All items are 0 qty — reject this indent instead")
      return
    }

    if (!warehouseLocationValue) {
      toast.error("Warehouse location is required")
      return
    }
    if (!(Number(receivingLeadTime) > 0)) {
      toast.error("Lead Time is required (number of days)")
      return
    }

    const order = selectedOrder
    const indentId = order.indentId || order.id
    setIsSubmitting(true)
    let payload: Record<string, any>
    try {
      // A retry keeps the photo already saved unless a new one is picked.
      let inventoryPhotoUrl = isRetry ? order.inventoryPhotoUrl || "" : ""
      if (inventoryPhotoFile) {
        const formData = new FormData()
        formData.append("file", inventoryPhotoFile)
        formData.append("folder", "indent-creation")
        const uploadRes = await fetch("/api/otp-supabase/attachments", { method: "POST", body: formData })
        const uploadJson = await uploadRes.json()
        // The same URL goes to PFMS as the indent's attachment, so a failed upload must not pass silently.
        if (!uploadJson.success) throw new Error(uploadJson.error || "Inventory photo upload failed")
        inventoryPhotoUrl = uploadJson.url
      }
      payload = { indentId, items: formItems, warehouseLocation: warehouseLocationValue, receivingLeadTime, inventoryPhotoUrl, remarks }

      // Step 1 (first submit only): save in OTP. The modal closes as soon as this is done.
      if (!isRetry) {
        const response = await fetch("/api/otp-supabase/indent-creation", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
        const result = await response.json()
        if (!result.success) throw new Error(result.error || "Update failed")
        toast.success(`Order ${order.orderNo} saved and moved to Material Receiving.`)
      }
    } catch (err: any) {
      console.error("Error submitting indent-creation:", err)
      toast.error(`Error: ${err.message}`)
      setIsSubmitting(false)
      return
    }
    setIsSubmitting(false)
    setIsDialogOpen(false)
    setSelectedOrder(null)
    fetchPendingOrders()
    // Step 2: PFMS in the background; the corner toast spins until PFMS answers.
    sendToPfms(indentId, order.orderNo, payload)
  }

  const sendToPfms = async (indentId: string, orderNo: string, payload: Record<string, any>) => {
    setPfmsSending((prev) => new Set(prev).add(indentId))
    fetchMaterialReceivedOrders()
    const loadingToast = toast.loading(`Sending ${orderNo} indent to Purchase…`)
    try {
      const response = await fetch("/api/otp-supabase/indent-creation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, retry: true }),
      })
      const result = await response.json()
      if (!result.success) throw new Error(result.error || "Purchase request failed")
      if (result.pfmsStatus === "created") {
        const nos: string[] = result.pfmsIndentNos
        toast.success(`${orderNo}: ${nos.length} Purchase indent${nos.length > 1 ? "s" : ""} created`, { description: nos.join(", "), id: loadingToast })
      } else {
        toast.error(result.pfmsStatus === "not_configured" ? `${orderNo}: NOT sent to Purchase — Purchase link is not configured` : `${orderNo}: NOT sent to Purchase`, {
          description: `${result.pfmsError || "Request failed"}. Use Retry Purchase in Material Receiving.`,
          duration: 12000,
          id: loadingToast,
        })
      }
    } catch (err: any) {
      toast.error(`${orderNo}: NOT sent to Purchase`, { description: `${err.message}. Use Retry Purchase in Material Receiving.`, duration: 12000, id: loadingToast })
    } finally {
      setPfmsSending((prev) => {
        const next = new Set(prev)
        next.delete(indentId)
        return next
      })
      fetchMaterialReceivedOrders()
    }
  }

  // The received qty moves to History and queues the order back into Packing List for a re-check; the rest
  // stays here (see indent-creation/material-received/route.ts).
  const receivedItems = (selectedMROrder?.rawItems || []).filter((it: any) => it.item_name in receivedQty)
  const receivedValid = receivedItems.length > 0 && receivedItems.every((it: any) => qtyOk(receivedQty[it.item_name], Number(it.qty)))
  const handleSubmitMR = async () => {
    if (!selectedMROrder || !receivedValid) return

    setIsSubmitting(true)
    try {
      const response = await fetch("/api/otp-supabase/indent-creation/material-received", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          indentId: selectedMROrder.indentId,
          items: receivedItems.map((it: any) => ({ item_name: it.item_name, qty: Number(receivedQty[it.item_name]) })),
        }),
      })
      const result = await response.json()

      if (result.success) {
        setIsMRDialogOpen(false)
        setSelectedMROrder(null)
        await fetchMaterialReceivedOrders()
        toast.success(`Order ${selectedMROrder.orderNo}: received material sent to Packing List.${result.pending ? ` ${result.pending} item(s) still pending here.` : ""}`)
      } else {
        throw new Error(result.error || "Update failed")
      }
    } catch (err: any) {
      console.error("Error submitting material-received:", err)
      toast.error(`Error: ${err.message}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  // One row per order on screen (search and filters applied); items and POs as numbered lines inside one cell.
  const handleExport = async () => {
    setExporting(true)
    try {
      const res = await fetch("/api/otp-supabase/indent-creation/po-status")
      const json = await res.json()
      if (!json.success) throw new Error(json.error || "Could not load PO details")
      const lines = [["Order No.", "Company Name", "Quotation No.", "Items List", "PO Attached", "PO Number"].join(",")]
      for (const order of filteredMaterialReceivedOrders) {
        const rows = json.data.filter((a: any) => a.indent_creation_id === order.indentId && a.active)
        const pos: string[] = order.rawItems.map((it: any) => Array.from(new Set(posFor(rows, it).map((a) => a.po_number))).join(", "))
        const done = pos.filter(Boolean).length
        lines.push(
          [
            order.orderNo,
            order.companyName,
            order.quotationNo,
            order.rawItems.map((it: any, i: number) => `${i + 1}. ${it.item_name} - Qty ${it.qty}`).join("\n"),
            done === 0 ? "No" : done === pos.length ? "Yes" : `Partial (${done}/${pos.length})`,
            done ? pos.map((po, i) => `${i + 1}. ${po || "No PO"}`).join("\n") : "",
          ].map((v) => csvCell(v, true)).join(",")
        )
      }
      downloadCsv(lines, `material-receiving_${new Date().toLocaleDateString("en-CA")}.csv`)
      if (json.statusError) toast.warning("Exported, but Purchase could not be reached", { description: `${json.statusError}. Some PO numbers may be missing.` })
    } catch (err: any) {
      toast.error(`Export failed: ${err.message}`)
    } finally {
      setExporting(false)
    }
  }

  const patchIndent = async (payload: Record<string, any>) => {
    setIsSubmitting(true)
    try {
      const response = await fetch("/api/otp-supabase/indent-creation", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
      const result = await response.json()
      if (!result.success) throw new Error(result.error || "Update failed")
      return true
    } catch (err: any) {
      toast.error(`Error: ${err.message}`)
      return false
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleReject = (order: any, zeroedItems?: { item_name: string; qty: number }[]) => {
    askConfirm(
      {
        title: "Reject Indent",
        message: `Reject indent for ${order.orderNo}? It moves to History and will not go back to Packing List.`,
        confirmText: "Reject",
        destructive: true,
      },
      async () => {
        const ok = await patchIndent({
          indentId: order.indentId || order.id,
          action: "reject",
          items: zeroedItems,
          by: currentUser?.fullName || currentUser?.username || "Admin",
        })
        if (ok) {
          setIsDialogOpen(false)
          setSelectedOrder(null)
          await fetchPendingOrders()
        }
      }
    )
  }

  const renderCellContent = (order: any, columnKey: string) => {
    const value = order[columnKey]
    switch (columnKey) {
      case "actions": {
        const items = order.rawItems || []
        const zeroCount = items.filter((it: any) => !(Number(it.qty) > 0)).length
        const allZero = items.length > 0 && zeroCount === items.length
        return (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              {!allZero && (
                <Button
                  size="sm"
                  onClick={() => handleProcess(order)}
                  className="h-7 px-2.5 text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90"
                >
                  Process
                </Button>
              )}
              {allZero && (
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={() => handleReject(order)}
                  disabled={isSubmitting}
                  className="h-7 px-2 text-xs font-medium"
                >
                  Reject
                </Button>
              )}
            </div>
            {zeroCount > 0 && (
              <StatusBadge tone="danger" className="w-fit text-[11px]">
                {allZero ? "All items 0 qty" : `${zeroCount} item(s) 0 qty`}
              </StatusBadge>
            )}
          </div>
        )
      }
      case "actionsMR":
        return (
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              onClick={() => handleProcessMR(order)}
              disabled={pfmsSending.has(order.indentId)}
              className="h-7 px-2.5 text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90"
            >
              Process
            </Button>
            {order.pfmsFailed && !pfmsSending.has(order.indentId) && (
              <Button size="sm" variant="outline" onClick={() => handleRetry(order)} title={order.pfmsError} className="h-7 px-2.5 text-xs font-medium">
                Retry Purchase
              </Button>
            )}
          </div>
        )
      case "pfmsIndentNos":
        return order.pfmsIndentNos.length ? (
          <Button size="sm" variant="ghost" className="h-7 gap-1.5 px-2 text-xs text-brand-700 hover:bg-accent" onClick={() => setIndentNosDialog({ orderNo: order.orderNo, nos: order.pfmsIndentNos })}>
            <Eye className="h-3.5 w-3.5" />
            {order.pfmsIndentNos.length} {order.pfmsIndentNos.length > 1 ? "indents" : "indent"}
          </Button>
        ) : pfmsSending.has(order.indentId) ? (
          <StatusBadge tone="info"><RefreshCw className="mr-1 inline h-3 w-3 animate-spin" />Sending to Purchase…</StatusBadge>
        ) : order.pfmsFailed ? (
          <span title={order.pfmsError}><StatusBadge tone="danger">Not sent to Purchase</StatusBadge></span>
        ) : (
          ""
        )
      case "itemList":
        return (
          <Button
            size="icon"
            variant="ghost"
            className="h-7 w-7 text-brand-700 hover:bg-accent"
            onClick={() => handleViewItemList(order)}
            title="View item list"
          >
            <Eye className="h-3.5 w-3.5" />
          </Button>
        )
      case "inventoryPhoto":
        return order.inventoryPhotoUrl ? (
          <a href={order.inventoryPhotoUrl} target="_blank" rel="noopener noreferrer">
            <StatusBadge tone="info">View Photo</StatusBadge>
          </a>
        ) : (
          <span className="text-muted-foreground text-xs">N/A</span>
        )
      case "materialReceived":
        return value ? (
          <StatusBadge tone={value === "Yes" ? "success" : value === "Rejected" || value === "Cancelled" ? "danger" : "warning"}>
            {value}
          </StatusBadge>
        ) : (
          ""
        )
      case "crmName":
        return value ? <StatusBadge tone="neutral">{value}</StatusBadge> : <span className="text-muted-foreground text-xs">-</span>
      default:
        return value ?? ""
    }
  }

  const activeRows =
    currentTab === "pending" ? filteredPendingOrders : currentTab === "material-received" ? filteredMaterialReceivedOrders : filteredHistoryOrders

  const tabs = useMemo(
    () => [
      { id: "pending", label: "Create-Indent", count: filteredPendingOrders.length },
      { id: "material-received", label: "Material Receiving", count: filteredMaterialReceivedOrders.length },
      { id: "history", label: "History", count: historyTotal },
    ],
    [filteredPendingOrders.length, filteredMaterialReceivedOrders.length, historyTotal]
  )

  const activeColumns = columns.options.filter((c) => columns.visible[c.key])

  const handleClearAllFilters = () => {
    setSearchTerm("")
    filters.clear()
  }

  const handleTabChange = (val: string) => {
    setCurrentTab(val)
    // Pending and Material Receiving were already fetched on load (Refresh re-reads them); only History pages by itself.
    if (val === "history") {
      setHistoryPage(1)
      fetchHistoryOrders()
    }
  }

  if (loading) {
    return (
      <MainLayout>
        <div className="flex items-center justify-center h-64">
          <RefreshCw className="h-8 w-8 animate-spin" />
          <span className="ml-2">Loading indent creation queue...</span>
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
            <Button onClick={fetchPendingOrders} className="mt-4">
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
          />
          <FilterSearch
            value={searchTerm}
            onChange={setSearchTerm}
            placeholder="Search order no, company, contact, quotation..."
            className="min-w-[220px] flex-1"
          />
          <StageFiltersDialog
            filters={filters}
            crmNames={[...crmNameOptionsFrom(filterByAccess([...pendingOrders, ...materialReceivedOrders], currentUser)), ...(history.facets.crmName || [])]}
            results={currentTab === "history" ? historyTotal : activeRows.length}
          />
          <Button
            onClick={() => {
              fetchPendingOrders()
              fetchMaterialReceivedOrders()
              fetchHistoryOrders()
            }}
            variant="outline"
            size="sm"
            className="h-9 gap-1.5 text-xs font-medium border-input bg-card hover:bg-accent"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </Button>
          {currentTab === "material-received" && (
            <Button
              onClick={handleExport}
              disabled={exporting || filteredMaterialReceivedOrders.length === 0}
              variant="outline"
              size="sm"
              className="h-9 gap-1.5 text-xs font-medium border-input bg-card hover:bg-accent"
            >
              {exporting ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              <span>Export</span>
            </Button>
          )}
          <ColumnSelector {...columns} />
        </div>

        <FilterChips chips={filters.chips} onClearAll={handleClearAllFilters} className="-mt-1" />

        {/* Unified Enterprise DataTable */}
        <div className="flex-1 flex flex-col min-h-0">
          <DataTable
            headers={activeColumns.map((col) => ({
              key: col.key,
              label: col.label,
              minWidth:
                col.key === "actions" || col.key === "actionsMR"
                  ? "110px"
                  : col.key === "itemList"
                  ? "70px"
                  : col.key === "companyName"
                  ? "200px"
                  : "140px",
            }))}
            data={currentTab === "history" ? historyPageRows : activeRows}
            keyExtractor={(order, idx) => order.id || order.indentId || order.orderNo || idx}
            loading={
              currentTab === "material-received"
                ? materialReceivedLoading
                : currentTab === "history"
                ? historyLoading
                : false
            }
            emptyTitle={
              searchTerm || filters.chips.length
                ? "No matching indents found"
                : currentTab === "pending"
                ? "No pending indents"
                : currentTab === "material-received"
                ? "No indents awaiting material"
                : "No processed indents found"
            }
            emptyDescription={
              searchTerm || filters.chips.length ? "Try adjusting your search or clearing the filters." : undefined
            }
            simpleFooter={currentTab !== "history"}
            currentPage={historyPage}
            itemsPerPage={historyPageSize}
            totalResults={currentTab === "history" ? filteredHistoryOrders.length : undefined}
            totalPages={Math.ceil(historyTotal / historyPageSize) || 1}
            onPageChange={setHistoryPage}
            onItemsPerPageChange={(n) => { setHistoryPageSize(n); setHistoryPage(1) }}
            itemsPerPageOptions={[25, 50, 100, 200]}
            renderRow={(order) => (
              <TableRow
                key={order.id || order.indentId || order.orderNo}
                className={`transition-colors ${order.priority === "urgent" ? "bg-destructive/10 hover:bg-destructive/15" : "hover:bg-secondary/50"}`}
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
                columns={columns.options}
                visibleColumns={columns.visible}
                record={order}
                renderCellContent={renderCellContent}
              />
            )}
          />
        </div>

        {/* Pending -> Material Received: Indent Creation process form */}
        <Dialog open={isDialogOpen} onOpenChange={(o) => !isSubmitting && setIsDialogOpen(o)}>
          <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{isRetry ? "Retry Purchase indent" : "Process Indent Creation"}</DialogTitle>
              <DialogDescription>
                {isRetry
                  ? `Purchase didn't accept this indent${selectedOrder?.pfmsError ? `: ${selectedOrder.pfmsError}` : ""}. Submitting sends the same details to Purchase again.`
                  : "Shortage qty will go to Material Receiving, and an indent will be raised for it."}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="grid grid-cols-5 gap-4">
                <div className="col-span-2 space-y-2">
                  <Label htmlFor="orderNo">Order No.</Label>
                  <Input id="orderNo" value={selectedOrder?.orderNo || ""} disabled />
                </div>
                <div className="col-span-3 space-y-2">
                  <Label htmlFor="companyName">Company Name</Label>
                  <Input id="companyName" value={selectedOrder?.companyName || ""} disabled />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="indentCreationFor">Indent Creation for</Label>
                <Input id="indentCreationFor" value={allFormZero ? "-" : creationFor} disabled />
              </div>

              <div className="space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <Label className="min-w-0 flex-1 leading-snug">
                    Items to indent — original qty, packed so far, remaining. Set 0 for an item that is not needed.
                  </Label>
                  <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
                    <span>Hide</span>
                    <Switch checked={hideItems} onCheckedChange={setHideItems} aria-label="Hide items" />
                  </label>
                </div>
                {!hideItems && (
                  <div className="divide-y rounded-md border">
                    {(selectedOrder?.rawItems || []).map((it: any) => {
                      const info = (selectedOrder?.orderItemSummary || []).find(
                        (x: any) => (x.item_name || "").trim().toLowerCase() === (it.item_name || "").trim().toLowerCase()
                      )
                      const qty = formQty[it.item_name] ?? ""
                      return (
                        <div key={it.item_name} className="space-y-1.5 p-2.5">
                          <p className="break-words text-sm font-medium">{it.item_name}</p>
                          <div className="grid grid-cols-4 items-end gap-1.5 text-center">
                            <div className="rounded bg-muted/50 px-1 py-1">
                              <p className="text-[10px] leading-tight text-muted-foreground">Original</p>
                              <p className="text-sm font-semibold">{info?.ordered ?? "-"}</p>
                            </div>
                            <div className="rounded bg-muted/50 px-1 py-1">
                              <p className="text-[10px] leading-tight text-muted-foreground">Packed</p>
                              <p className="text-sm font-semibold">{info?.packed ?? "-"}</p>
                            </div>
                            <div className="rounded bg-muted/50 px-1 py-1">
                              <p className="text-[10px] leading-tight text-muted-foreground">Remaining</p>
                              <p className="text-sm font-semibold">{info?.remaining ?? "-"}</p>
                            </div>
                            <div>
                              <p className="text-[10px] leading-tight text-muted-foreground">Indent Qty</p>
                              <Input
                                type="number"
                                min={0}
                                className="h-8 px-2 text-right"
                                value={qty}
                                onChange={(e) => setFormQty((prev) => ({ ...prev, [it.item_name]: e.target.value }))}
                              />
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
                {allFormZero && <p className="text-xs text-destructive">All items are 0 qty — nothing to indent. Reject this indent instead.</p>}
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="warehouseLocation">
                    Warehouse location <span className="text-destructive">*</span>
                  </Label>
                  <Select value={warehouseLocationValue} onValueChange={setWarehouseLocationValue}>
                    <SelectTrigger id="warehouseLocation">
                      <SelectValue placeholder="Select location" />
                    </SelectTrigger>
                    <SelectContent>
                      {INDENT_WAREHOUSES.map((w) => (
                        <SelectItem key={w} value={w}>{w}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="leadTime">
                    Lead Time <span className="text-destructive">*</span>
                  </Label>
                  <Input
                    type="number"
                    min={1}
                    id="leadTime"
                    value={receivingLeadTime}
                    onChange={(e) => setReceivingLeadTime(e.target.value)}
                    placeholder="Enter no. of days"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="inventoryPhoto">Inventory Photo</Label>
                <Input id="inventoryPhoto" type="file" accept="image/*" onChange={(e) => setInventoryPhotoFile(e.target.files?.[0] || null)} />
                {inventoryPhotoFile && <p className="text-sm text-muted-foreground">Selected: {inventoryPhotoFile.name}</p>}
                {isRetry && !inventoryPhotoFile && selectedOrder?.inventoryPhotoUrl && <p className="text-sm text-muted-foreground">Saved photo will be sent again unless you pick a new one.</p>}
              </div>

              <div className="space-y-2">
                <Label htmlFor="remarks">Remarks</Label>
                <Textarea id="remarks" value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder="Enter remarks..." />
              </div>

              <div className="flex justify-end gap-2">
                <Button variant="outline" disabled={isSubmitting} onClick={() => setIsDialogOpen(false)}>
                  Cancel
                </Button>
                {allFormZero && !isRetry ? (
                  <Button
                    variant="destructive"
                    disabled={isSubmitting}
                    onClick={() => handleReject(selectedOrder, formItems.map((it) => ({ item_name: it.item_name, qty: 0 })))}
                  >
                    Reject Indent
                  </Button>
                ) : (
                <Button onClick={handleSubmit} disabled={isSubmitting}>
                  {isSubmitting ? (
                    <>
                      <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                      {isRetry ? "Preparing…" : "Saving…"}
                    </>
                  ) : isRetry ? (
                    "Retry Purchase"
                  ) : (
                    "Submit"
                  )}
                </Button>
                )}
              </div>
            </div>
          </DialogContent>
        </Dialog>

        {/* Material Receiving: tick the items that arrived; the rest stay pending */}
        <Dialog open={isMRDialogOpen} onOpenChange={(o) => !isSubmitting && setIsMRDialogOpen(o)}>
          <DialogContent className="flex max-h-[85vh] max-w-2xl flex-col overflow-hidden">
            <DialogHeader>
              <DialogTitle>Receive material — {selectedMROrder?.orderNo}</DialogTitle>
              <DialogDescription>
                Tick the items that have arrived and enter the received qty. It goes to Packing List; the rest stays pending here.
              </DialogDescription>
              {poStatus?.error && <p className="text-sm text-destructive">Purchase status unavailable: {poStatus.error}</p>}
            </DialogHeader>
            {(selectedMROrder?.rawItems || []).length > 1 && (
              <label className="flex w-fit cursor-pointer items-center gap-3 px-3 text-sm font-medium">
                <Checkbox
                  checked={receivedItems.length === selectedMROrder.rawItems.length}
                  onCheckedChange={(c) => setReceivedQty(c === true ? { ...allPending(selectedMROrder), ...receivedQty } : {})}
                />
                All items received
              </label>
            )}
            <ul className="min-h-0 flex-1 divide-y overflow-y-auto rounded-md border">
              {(selectedMROrder?.rawItems || []).map((it: any) => {
                const pos = posFor(poStatus?.rows, it)
                const ticked = it.item_name in receivedQty
                const qty = receivedQty[it.item_name]
                const pending = Number(it.qty)
                return (
                  <li key={it.item_name} className="flex flex-wrap items-start justify-end gap-x-3 p-3 hover:bg-accent/50">
                    <label className="flex min-w-[14rem] flex-1 cursor-pointer items-start gap-3">
                      <Checkbox
                        className="mt-0.5"
                        checked={ticked}
                        onCheckedChange={(c) =>
                          setReceivedQty(({ [it.item_name]: _, ...others }) => (c === true ? { ...others, [it.item_name]: String(it.qty) } : others))
                        }
                      />
                      <span className="min-w-0 flex-1 space-y-1">
                        <span className="block break-words text-sm font-medium">{it.item_name}</span>
                        {poStatus?.rows === null ? (
                          <span className="block text-xs text-muted-foreground">Loading PO…</span>
                        ) : pos.length === 0 ? (
                          <span className={`block text-xs ${ticked && !poStatus?.error ? "text-destructive" : "text-muted-foreground"}`}>
                            {ticked && !poStatus?.error ? "No PO is attached to this item. Check that it has really arrived." : "No PO yet"}
                          </span>
                        ) : (
                          pos.map((a: any, i: number) => (
                            <span key={i} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                              {a.po_number} <PoStage status={a.status} />
                            </span>
                          ))
                        )}
                      </span>
                    </label>
                    <div className="shrink-0 text-right text-sm">
                      {ticked ? (
                        <>
                          <span className="flex items-center gap-2">
                            <Input
                              type="number"
                              min={1}
                              max={pending}
                              step={1}
                              value={qty}
                              onChange={(e) => setReceivedQty((prev) => ({ ...prev, [it.item_name]: e.target.value }))}
                              aria-label={`Received qty of ${it.item_name}`}
                              aria-invalid={!qtyOk(qty, pending)}
                              className="h-8 w-20 text-right"
                            />
                            of {it.qty}
                          </span>
                          {!qtyOk(qty, pending) ? (
                            <span className="block text-xs text-destructive">Enter 1 to {it.qty}</span>
                          ) : (
                            Number(qty) < pending && <span className="block text-xs text-muted-foreground">{pending - Number(qty)} stays pending</span>
                          )}
                        </>
                      ) : (
                        <>Qty {it.qty}</>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={isSubmitting} onClick={() => setIsMRDialogOpen(false)}>
                Cancel
              </Button>
              <Button onClick={handleSubmitMR} disabled={!receivedValid || isSubmitting}>
                {isSubmitting && <RefreshCw className="h-4 w-4 mr-2 animate-spin" />}
                {isSubmitting ? "Saving…" : `Receive ${receivedItems.length || ""} item${receivedItems.length === 1 ? "" : "s"}`}
              </Button>
            </div>
          </DialogContent>
        </Dialog>

        {/* Indent numbers PFMS returned for this row (one per item) */}
        <Dialog open={!!indentNosDialog} onOpenChange={(o) => !o && setIndentNosDialog(null)}>
          <DialogContent className="flex max-h-[85vh] max-w-sm flex-col overflow-hidden">
            <DialogHeader>
              <DialogTitle>Indent No.</DialogTitle>
              <DialogDescription>Order {indentNosDialog?.orderNo} — one Purchase indent per item.</DialogDescription>
            </DialogHeader>
            <ul className="min-h-0 flex-1 divide-y overflow-y-auto rounded-md border text-sm">
              {indentNosDialog?.nos.map((n) => (
                <li key={n} className="px-3 py-2 font-medium">{n}</li>
              ))}
            </ul>
          </DialogContent>
        </Dialog>

        {/* Item List Dialog */}
        <Dialog open={itemListDialogOpen} onOpenChange={setItemListDialogOpen}>
          <DialogContent className={`${poStatus ? "max-w-3xl" : "max-w-md"} max-h-[85vh] flex flex-col overflow-hidden`}>
            <DialogHeader>
              <div className="flex items-center justify-between gap-2 pr-6">
                <DialogTitle>Item List</DialogTitle>
                {poStatus && (
                  <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" disabled={poStatus.rows === null} onClick={() => loadPoStatus(poStatus.indentId)}>
                    <RefreshCw className={`h-3.5 w-3.5 ${poStatus.rows === null ? "animate-spin" : ""}`} />
                    {poStatus.rows === null ? "Syncing…" : "Sync PO status"}
                  </Button>
                )}
              </div>
              {poStatus?.error && <DialogDescription className="text-destructive">Purchase status unavailable: {poStatus.error}</DialogDescription>}
            </DialogHeader>
            <div className="flex-1 overflow-y-auto border rounded-md">
            <Table containerClassName="overflow-visible">
              <TableHeader className="sticky top-0 bg-background z-10">
                <TableRow>
                  <TableHead className="w-12">#</TableHead>
                  <TableHead>Item Name</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  {poStatus && <TableHead>PO</TableHead>}
                  {poStatus && <TableHead>Status</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {itemListDialogItems.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={poStatus ? 5 : 3} className="text-center text-muted-foreground">
                      No items
                    </TableCell>
                  </TableRow>
                ) : (
                  itemListDialogItems.map((item: any, idx: number) => (
                    <TableRow key={idx}>
                      <TableCell className="text-muted-foreground">{idx + 1}</TableCell>
                      <TableCell>{item.item_name}</TableCell>
                      <TableCell className="text-right">{item.qty}</TableCell>
                      {poStatus &&
                        (() => {
                          const links = posFor(poStatus.rows, item)
                          if (poStatus.rows === null) return <TableCell colSpan={2} className="text-muted-foreground">Loading…</TableCell>
                          if (links.length === 0) return <TableCell colSpan={2} className="text-muted-foreground">No PO yet</TableCell>
                          return (
                            <>
                              <TableCell>
                                {links.map((a: any, i: number) => (
                                  <p key={i} className="whitespace-nowrap">{a.po_number} <span className="text-muted-foreground">({a.qty})</span></p>
                                ))}
                              </TableCell>
                              <TableCell>
                                {links.map((a: any, i: number) => (
                                  <p key={i} className="whitespace-nowrap">
                                    <PoStage status={a.status} />
                                  </p>
                                ))}
                              </TableCell>
                            </>
                          )
                        })()}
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
        {confirmDialog}
      </div>
    </MainLayout>
  )
}
