// ==============================================================================
// otp-utils.ts
// Formatters and converters between Supabase Views and UI Table models
// ==============================================================================

import { summarizeOrderItems, nameKey } from "@/lib/packed-qty"
import { FIELD_DEFS, FIELD_DB_COLUMN, getSectionForMode, type FieldKey } from "@/lib/dispatch-mode"

// Packaging and Dispatch History has no per-mode static columns (11 modes x
// several fields each would be an unmanageable column explosion) — instead
// this renders every populated field FIELD_DEFS says this row's own
// transport_mode has, as one "Label: value" list, from the single set of
// generic columns every mode shares (see lib/dispatch-mode.ts).
// <input type="datetime-local"> wants local "YYYY-MM-DDTHH:mm", not an ISO/UTC string.
function toDatetimeLocal(value: any): string {
  if (!value) return ""
  const d = new Date(value)
  if (isNaN(d.getTime())) return ""
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

function buildDispatchModeDetails(row: any): string {
  const section = getSectionForMode(row.transport_mode)
  const defs = FIELD_DEFS[section] || []
  const parts: string[] = []
  for (const def of defs) {
    // These two already have their own dedicated History columns.
    if (def.key === "receiving_copy_url" || def.key === "expense_amount") continue
    const dbCol =
      def.key === "driver_name" ? "transporter_name" : def.key === "driver_mobile" ? "transporter_contact" : def.key
    const val = row[dbCol]
    if (val !== null && val !== undefined && val !== "") {
      parts.push(`${def.label}: ${def.key === "event_datetime" ? formatDateTime(val) : val}`)
    }
  }
  return parts.join(" | ")
}

export function formatDateTime(dateVal: any): string {
  if (!dateVal) return ""
  try {
    const d = new Date(dateVal)
    if (isNaN(d.getTime())) return String(dateVal)
    const day = String(d.getDate()).padStart(2, "0")
    const month = String(d.getMonth() + 1).padStart(2, "0")
    const year = d.getFullYear()
    const hours = String(d.getHours()).padStart(2, "0")
    const minutes = String(d.getMinutes()).padStart(2, "0")
    return `${day}/${month}/${year} ${hours}:${minutes}`
  } catch {
    return String(dateVal)
  }
}

export function formatDateOnly(dateVal: any): string {
  if (!dateVal) return ""
  try {
    const d = new Date(dateVal)
    if (isNaN(d.getTime())) return String(dateVal)
    const day = String(d.getDate()).padStart(2, "0")
    const month = String(d.getMonth() + 1).padStart(2, "0")
    const year = d.getFullYear()
    return `${day}/${month}/${year}`
  } catch {
    return String(dateVal)
  }
}

// Maps a row from /api/otp-supabase/order-acceptable (Stage 1, against the
// new otp_orders / otp_orders_acceptable tables) into the same UI field
// names order_acceptable.tsx's pendingColumns/historyColumns already expect.
// A "pending" row is a plain otp_orders row; a "history" row is an
// otp_orders_acceptable row with the parent order nested under `order`
// (from `.select("*, order:otp_orders(*)")`). Handles both shapes.
export function mapOrderAcceptableRowToUI(row: any): any {
  if (!row) return {}

  const acceptance = row.order ? row : null // set only on history rows
  const order = row.order || row // the otp_orders fields, either nested or top-level

  const items = order.items || []
  const itemFields: Record<string, any> = {}
  items.forEach((it: any, idx: number) => {
    const n = idx + 1
    itemFields[`itemName${n}`] = it?.item_name || ""
    itemFields[`quantity${n}`] = it?.quantity || ""
  })

  return {
    id: order.id,
    orderId: order.id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    paymentMode: order.payment_mode || "",
    paymentTerms: order.payment_terms_days || 0,
    email: order.email || "",
    transportMode: order.transport_mode || "",
    destination: order.destination || "",
    poNumber: order.po_number || "",
    quotationCopy: order.quotation_copy || "",
    acceptanceCopy: order.acceptance_file_upload || "",
    amount: order.amount_with_tax || 0,
    gstNo: order.gst_number || "",
    totalOrderQty: order.total_qty || 0,

    // Stage 1 (Order Acceptable)
    isOrderAcceptable: acceptance?.is_order_acceptable || "",
    orderAcceptanceChecklist: acceptance?.acceptance_checklist || "",
    remarks: acceptance?.remark || "",
    remark: acceptance?.remark || "",
    processedBy: acceptance?.processed_by || "",
    plannedAt: order.order_acceptable_planned,
    ciPlanned: acceptance?.check_inventory_planned,
    planned: formatDateTime(order.order_acceptable_planned),
    actual: acceptance ? formatDateTime(row.created_at) : "",

    rawItems: items,
    ...itemFields,
  }
}

// Maps a Pending row from /api/otp-supabase/proforma-invoice (an
// otp_orders_acceptable row, joined to its parent otp_orders) into the UI
// field names proforma-invoice/page.tsx expects. Only reached when
// otp_orders.payment_mode = 'pi against advance' — see order-acceptable/route.ts.
export function mapProformaInvoicePendingRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const items = order.items || []

  return {
    id: order.id,
    orderId: order.id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    paymentMode: order.payment_mode || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    paymentTerms: order.payment_terms_days || 0,
    transportMode: order.transport_mode || "",
    destination: order.destination || "",
    poNumber: order.po_number || "",
    quotationCopy: order.quotation_copy || "",
    acceptanceCopy: order.acceptance_file_upload || "",
    totalOrderQty: order.total_qty || 0,
    amount: order.amount_with_tax || 0,
    plannedAt: row.proforma_invoice_planned,
    planned: formatDateTime(row.proforma_invoice_planned),
    rawItems: items,
  }
}

// Maps a row from /api/otp-supabase/proforma-invoice?status=payment-against-pi
// (an otp_proforma_invoice row with payment_against_pi still null, joined
// to its parent otp_orders) into the UI field names proforma-invoice/page.tsx
// expects for that tab.
export function mapProformaInvoicePaymentAgainstPiRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const items = order.items || []

  return {
    id: row.id,
    proformaInvoiceId: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    paymentMode: order.payment_mode || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    paymentTerms: order.payment_terms_days || 0,
    transportMode: order.transport_mode || "",
    destination: order.destination || "",
    poNumber: order.po_number || "",
    quotationCopy: order.quotation_copy || "",
    acceptanceCopy: order.acceptance_file_upload || "",
    totalOrderQty: order.total_qty || 0,
    amount: order.amount_with_tax || 0,

    piNumber: row.pi_number || "",
    piAmount: row.pi_amount ?? "",
    piUploadUrl: row.pi_upload_url || "",
    remark: row.remark || "",
    createdBy: row.created_by || "",
    planned: formatDateTime(order.acceptable?.proforma_invoice_planned),

    rawItems: items,
  }
}

// Maps a History row from /api/otp-supabase/proforma-invoice (an
// otp_proforma_invoice row, joined to its parent otp_orders) into the UI
// field names proforma-invoice/page.tsx expects.
export function mapProformaInvoiceHistoryRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const items = order.items || []

  return {
    id: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    paymentMode: order.payment_mode || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    paymentTerms: order.payment_terms_days || 0,
    transportMode: order.transport_mode || "",
    destination: order.destination || "",
    poNumber: order.po_number || "",
    quotationCopy: order.quotation_copy || "",
    acceptanceCopy: order.acceptance_file_upload || "",
    totalOrderQty: order.total_qty || 0,
    amount: order.amount_with_tax || 0,

    piNumber: row.pi_number || "",
    piAmount: row.pi_amount ?? "",
    piUploadUrl: row.pi_upload_url || "",
    remark: row.remark || "",
    createdBy: row.created_by || "",
    paymentReceived: row.payment_against_pi || "",
    paymentRemark: row.payment_against_pi_remark || "",
    planned: formatDateTime(order.acceptable?.proforma_invoice_planned),
    // updated_at, not created_at — that's when Payment Against PI was
    // actually confirmed (the row is inserted at PI-submit time but only
    // updated, via payment-against-pi/route.ts, once this stage completes).
    actual: formatDateTime(row.updated_at),

    rawItems: items,
  }
}

// Maps a Pending row from /api/otp-supabase/delivery-note (an
// otp_orders_acceptable row, joined to its parent otp_orders) into the UI
// field names delivery-note/page.tsx expects.
export function mapDeliveryNotePendingRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const items = order.items || []

  return {
    id: order.id,
    orderId: order.id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    paymentMode: order.payment_mode || "",
    paymentTerms: order.payment_terms_days || 0,
    transportMode: order.transport_mode || "",
    destination: order.destination || "",
    poNumber: order.po_number || "",
    quotationCopy: order.quotation_copy || "",
    acceptanceCopy: order.acceptance_file_upload || "",
    totalOrderQty: order.total_qty || 0,
    amount: order.amount_with_tax || 0,
    calibrationRequired: order.calibration_required === true ? "YES" : order.calibration_required === false ? "NO" : "",
    calibrationType: order.calibration_type || "",
    DeliveryNoteForInvoiceRequired: order.debit_note_for_invoice_required === true ? "YES" : order.debit_note_for_invoice_required === false ? "NO" : "",
    transportId: order.transport_id || "",
    gstNumber: order.gst_number || "",
    vehicleNumber: order.vehicle_number || "",
    dispatchLocation: order.dispatch_location || "",
    directDispatchDetails: order.direct_dispatch_details || "",
    paymentAttachmentUrl: order.payment_attachment_url || "",
    srnAttachmentUrl: order.srn_attachment_url || "",
    remarks: order.remarks || "",
    planned: formatDateTime(row.debit_note_planned),
    rawItems: items,
  }
}

// Maps a History row from /api/otp-supabase/delivery-note (an
// otp_debit_note row, joined to its parent otp_orders) into the UI field
// names delivery-note/page.tsx expects.
export function mapDeliveryNoteHistoryRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const items = order.items || []

  return {
    id: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(row.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    paymentMode: order.payment_mode || "",
    paymentTerms: order.payment_terms_days || 0,
    transportMode: order.transport_mode || "",
    destination: order.destination || "",
    poNumber: order.po_number || "",
    quotationCopy: order.quotation_copy || "",
    acceptanceCopy: order.acceptance_file_upload || "",
    totalOrderQty: order.total_qty || 0,
    amount: order.amount_with_tax || 0,
    calibrationRequired: order.calibration_required === true ? "YES" : order.calibration_required === false ? "NO" : "",
    calibrationType: order.calibration_type || "",
    DeliveryNoteForInvoiceRequired: order.debit_note_for_invoice_required === true ? "YES" : order.debit_note_for_invoice_required === false ? "NO" : "",
    transportId: order.transport_id || "",
    gstNumber: order.gst_number || "",
    vehicleNumber: order.vehicle_number || "",
    dispatchLocation: order.dispatch_location || "",
    directDispatchDetails: order.direct_dispatch_details || "",
    paymentAttachmentUrl: order.payment_attachment_url || "",
    srnAttachmentUrl: order.srn_attachment_url || "",
    remarks: order.remarks || "",

    dnNumber: row.dn_number || "",
    dnAttachmentUrl: row.dn_attachment_url || "",
    createdBy: row.created_by || "",
    planned: formatDateTime(order.acceptable?.debit_note_planned),
    actual: formatDateTime(row.created_at),

    rawItems: items,
  }
}

// Maps a row from /api/otp-supabase/packing-list (Stage 2, against
// otp_orders / otp_orders_acceptable / otp_check_inventory) into the same UI
// field names packing-list/page.tsx's pendingColumns/historyColumns
// already expect. Both the pending and history branches of that API return
// the same { order, acceptance, inventory } shape, so this mapper doesn't
// need to guess which endpoint a row came from.
// Updated rows: tag each item the quotation changed with { delta, isNew } (isNew = nothing of it was accounted before).
function withChanges(summary: any[], changes?: { name: string; delta: number }[] | null) {
  if (!changes) return summary
  const byName = new Map(changes.map((c) => [nameKey(c.name), c.delta]))
  return summary.map((it) => { const delta = byName.get(nameKey(it.item_name)); return delta ? { ...it, change: { delta, isNew: delta === it.ordered } } : it })
}

export function mapCheckInventoryRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const acceptance = row.acceptance || null // Stage 1 outcome, if it exists
  const inventory = row.inventory || null // Stage 2 outcome, only on history rows
  const scanType: "new" | "repeat" | "updated" = row.scanType || "new"

  // When this pending wave is due, as on the dashboard (Database/114): a partial order from the day its shortage came
  // back; an updated one has no date, nothing records when its quotation changed.
  const plannedAt = scanType === "new" ? acceptance?.check_inventory_planned : scanType === "repeat" ? row.dueSince : null

  // "repeat"/"updated" pending rows compare against a specific item subset
  // (the outstanding shortage ledger, or just the quotation-drift delta),
  // not the order's full item list — everything else on the order was
  // already resolved in an earlier wave. Both shapes carry the same
  // {item_name, item_code, shortage_qty, shortageLedgerId?} fields — see
  // packing-list/route.ts's GET.
  const lines: any[] =
    scanType === "repeat" || scanType === "updated"
      ? (row.shortageItems || []).map((it: any) => ({
          item_name: it.item_name,
          item_code: it.item_code,
          quantity: it.shortage_qty,
          shortageLedgerId: it.shortageLedgerId,
          srn_required: !!it.srn_required,
          releasedStockAvailable: it.releasedStockAvailable || [],
        }))
      : order.items || []
  // Scans are matched by item name, so one item on two lines (two receipts waiting to be packed) would count the
  // same scan twice: keep one line with the total. The first ledger id is the newest (the API sorts them so).
  const byItem = new Map<string, any>()
  for (const it of lines) {
    const same = byItem.get(nameKey(it.item_name))
    if (same) same.quantity = (Number(same.quantity) || 0) + (Number(it.quantity) || 0)
    else byItem.set(nameKey(it.item_name), { ...it })
  }
  const rawItems = Array.from(byItem.values())
  const itemFields: Record<string, any> = {}
  rawItems.forEach((it: any, idx: number) => {
    const n = idx + 1
    itemFields[`itemName${n}`] = it?.item_name || ""
    itemFields[`quantity${n}`] = it?.quantity || ""
  })

  return {
    id: order.id,
    orderId: order.id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    // Packing List hold / priority (otp_orders.is_hold, priority, hold_by, hold_at).
    isHold: order.is_hold === true,
    priority: order.priority === "urgent" ? "urgent" : "regular",
    holdBy: order.hold_by || "",
    holdAt: formatDateTime(order.hold_at),
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    paymentMode: order.payment_mode || "",
    paymentTerms: order.payment_terms_days || 0,
    email: order.email || "",
    transportMode: order.transport_mode || "",
    destination: order.destination || "",
    poNumber: order.po_number || "",
    quotationCopy: order.quotation_copy || "",
    acceptanceCopy: order.acceptance_file_upload || "",
    amount: order.amount_with_tax || 0,
    totalOrderQty: order.total_qty || 0,

    // Stage 1 (Order Acceptable) outcome — already-completed context, shown
    // on this stage's tables too since a Check Inventory row can't exist
    // without having passed Stage 1 first.
    isOrderAcceptable: acceptance?.is_order_acceptable || "",
    orderAcceptanceChecklist: acceptance?.acceptance_checklist || "",
    remarks: acceptance?.remark || "",

    // Stage 2 (Check Inventory)
    availabilityStatus: inventory?.availability_status || "",
    inventoryStatus: inventory?.availability_status || "",
    inventoryRemarks: inventory?.remark || "",
    customerWantsMaterialAs: inventory?.customer_wants_material_as || "",
    warehouseLocation: inventory?.warehouse_location || "",
    lineItemNumber: inventory?.line_item_number ?? "",
    totalQty: inventory?.total_qty ?? "",
    materialReceivedLeadTime: inventory?.material_received_lead_time ?? "",
    createdBy: inventory?.created_by || "",
    processedDate: inventory?.actual_date,
    plannedAt,
    planned: formatDateTime(plannedAt),
    actual: inventory ? formatDateTime(inventory.created_at) : "",

    // Auto-derived, not user-selected — lets the person running Packing
    // List tell at a glance which orders have never had a scan, which are
    // back for a re-check after Indent Creation's Material Received, and
    // which need a recheck because the quotation itself changed after
    // this order was already (fully) scanned before.
    scanType,
    // UI label only: the stored scan type stays "repeat" ("Partial" = a re-pack of a partly packed order).
    // awaitingFirstScan: indent received for an order with nothing scanned yet -> first scan, so New tab + "Material Received" badge.
    status: row.awaitingFirstScan ? "Material Received" : scanType === "repeat" ? "Partial" : scanType === "updated" ? "Updated" : "New",
    tab: row.awaitingFirstScan ? "new" : scanType,

    // History-only: item names whose live quotation now wants LESS than
    // what's already been processed for this order — see
    // packing-list/route.ts's computeReconciliation. Read-only flag, no
    // edit action — the user is pointed back to Packing List's own
    // Pending tab for anything that CAN still be auto-reconciled.
    overResolvedItems: row.overResolvedItems || [],

    // History-only: whether this scan wave can still be edited (all its
    // Pre-Invoice / Indent Creation / ledger rows uncommitted), its
    // Pre-Invoice state ("pending" | "processed" | "none") for the filter,
    // and the wave's own recorded items (with the quotation-adjusted
    // suggested_ordered_qty) for the edit dialog — see packing-list/route.ts.
    editable: !!row.editable,
    editRequest: row.editRequest || null,
    preInvoiceStatus: row.preInvoiceStatus || "",
    inventoryId: inventory?.id || "",
    inventoryItems: inventory?.items || [],

    // items in {name, qty} shape (not {item_name, quantity}) so the existing
    // "Items Not Available" prefill logic in packing-list/page.tsx (which
    // reads item.name/item.qty) keeps working unchanged.
    items: rawItems.map((it: any) => ({
      name: it.item_name,
      qty: it.quantity,
      shortageLedgerId: it.shortageLedgerId,
      releasedStockAvailable: it.releasedStockAvailable || [],
    })),
    rawItems,
    // Process form reference: the order's FULL original item list with how much of each is already
    // packed (all earlier waves) and what is still left. A "new" order has nothing packed yet.
    orderItemSummary: withChanges(summarizeOrderItems(order.items, row.packedByName), scanType === "updated" ? row.changes : null),
    ...itemFields,
  }
}

// Maps a row from /api/otp-supabase/pre-invoice (against otp_pre_invoice_queue,
// joined to its parent otp_orders) into the UI field names pre-invoice/page.tsx
// expects. One otp_orders row can produce more than one queue row over time
// (one per wave — Check Inventory's available qty, later Material Received's
// partial receipts), so orderNo/companyName come from the row's own `order`,
// not assumed unique per order.
// Outstanding shortage qty for an order. A first-time shortage sits in
// otp_indent_creation (open until Material Received is answered) and only
// moves into the otp_check_inventory_shortage ledger after that — counting
// just the ledger showed 0 for every order whose shortage was still in
// Indent Creation. Needs the route to embed both `shortages` and `indents`.
export function orderPendingShortageQty(order: any): number {
  const ledger = (order?.shortages || [])
    .filter((s: any) => s.status === "pending")
    .reduce((sum: number, s: any) => sum + (Number(s.shortage_qty) || 0), 0)
  const indent = (order?.indents || [])
    .filter((i: any) => i.material_received == null)
    .reduce(
      (sum: number, i: any) => sum + (i.items || []).reduce((s: number, it: any) => s + (Number(it.qty) || 0), 0),
      0
    )
  return ledger + indent
}

export function mapPreInvoiceRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const pendingQty = orderPendingShortageQty(order)

  return {
    id: row.id,
    queueId: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: row.quotation_number || order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    priority: order.priority === "urgent" ? "urgent" : "regular",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    email: order.email || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    sourceStage: row.source_stage || "",
    totalQty: order.total_qty || 0,
    pendingQty,
    items: (row.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code, installation: it.installation })),
    rawItems: row.items || [],
    // Pending: falls back to the live otp_orders.payment_mode (pre-select
    // default). History: row.payment_mode is the snapshot saved at
    // Pre-Invoice-submit time, which wins once it's set.
    paymentMode: row.payment_mode || order.payment_mode || "",

    createdBy: row.created_by || "",
    status: row.status || "",
    // CRM edit request waiting for Packing List: the wave is locked until it is applied (or withdrawn).
    editRequest: row.edit_request || null,
    editStatus: row.edit_request ? "Waiting for Updation" : "",

    calibrationRequired: row.calibration_required === true ? "YES" : row.calibration_required === false ? "NO" : "",
    calibrationType: row.calibration_type || "",
    certHardcopyRequired: row.cert_hardcopy_required === true ? "YES" : row.cert_hardcopy_required === false ? "NO" : "",
    hardcopyDeliveryType: row.hardcopy_delivery_type || "",
    hardcopyDeliveryAddress: row.hardcopy_delivery_address || "",
    DeliveryNoteForInvoiceRequired:
      row.debit_note_for_invoice_required === true ? "YES" : row.debit_note_for_invoice_required === false ? "NO" : "",
    transportId: row.transport_id || "",
    gstNumber: row.gst_number || "",
    vehicleNumber: row.vehicle_number || "",
    dispatchLocation: row.dispatch_location || "",
    directDispatchDetails: row.direct_dispatch_details || "",
    paymentAttachmentUrl: row.payment_attachment_url || "",
    srnAttachmentUrl: row.srn_attachment_url || "",
    remarks: row.remarks || "",
    // No planned date is stored: a wave is due the day it reaches Pre-Invoice (same as the dashboard, Database/114).
    plannedAt: row.created_at,
    planned: formatDateTime(row.created_at),
    actual: formatDateTime(row.invoiced_at),

    // History-only: this wave's qty reductions (see Database/55_otp_released_stock.sql)
    // — a durable trail of why this queue row shipped less than Check
    // Inventory originally queued for it, and where the freed qty went.
    releasedStockReasons: row.released || [],
  }
}

// Maps a Pending row from /api/otp-supabase/delivery-note-for-invoice (an
// otp_pre_invoice_queue row, joined to its parent otp_orders) into the UI
// field names delivery-note-for-invoice/page.tsx expects.
export function mapDeliveryNoteForInvoicePendingRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}

  return {
    id: row.id,
    queueId: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: row.quotation_number || order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    priority: order.priority === "urgent" ? "urgent" : "regular",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    sourceStage: row.source_stage || "",
    plannedAt: row.debit_note_planned,
    planned: formatDateTime(row.debit_note_planned),
    items: (row.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code, installation: it.installation })),
    rawItems: row.items || [],
  }
}

// Maps a History row from /api/otp-supabase/delivery-note-for-invoice (an
// otp_debit_note_for_invoice row, joined to its parent otp_orders +
// otp_pre_invoice_queue) into the UI field names
// delivery-note-for-invoice/page.tsx expects.
export function mapDeliveryNoteForInvoiceHistoryRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const queue = row.queue || {}

  return {
    id: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: queue.quotation_number || order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    sourceStage: queue.source_stage || "",
    items: (queue.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code, installation: it.installation })),
    rawItems: queue.items || [],

    amount: row.amount ?? "",
    dnNumber: row.dn_number || "",
    dnAttachmentUrl: row.dn_attachment_url || "",
    createdBy: row.created_by || "",
    planned: formatDateTime(queue.debit_note_planned),
    actual: formatDateTime(row.created_at),
  }
}

// Maps a Pending row from /api/otp-supabase/make-invoice (an
// otp_pre_invoice_queue row, joined to its parent otp_orders) into the UI
// field names make-invoice/page.tsx expects.
export function mapMakeInvoicePendingRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}

  return {
    id: row.id,
    queueId: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: row.quotation_number || order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    priority: order.priority === "urgent" ? "urgent" : "regular",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    paymentMode: order.payment_mode || "",
    paymentTerms: order.payment_terms_days || 0,
    transportMode: order.transport_mode || "",
    destination: order.destination || "",
    poNumber: order.po_number || "",
    quotationCopy: order.quotation_copy || "",
    acceptanceCopy: order.acceptance_file_upload || "",
    totalOrderQty: order.total_qty || 0,
    totalQty: order.total_qty || 0,
    pendingQty: orderPendingShortageQty(order),
    amount: order.amount_with_tax || 0,
    sourceStage: row.source_stage || "",
    DeliveryNoteForInvoiceRequired: row.debit_note_for_invoice_required === true ? "YES" : row.debit_note_for_invoice_required === false ? "NO" : "",
    calibrationRequired: row.calibration_required === true ? "YES" : row.calibration_required === false ? "NO" : "",
    calibrationType: row.calibration_type || "",
    transportId: row.transport_id || "",
    gstNumber: row.gst_number || "",
    vehicleNumber: row.vehicle_number || "",
    dispatchLocation: row.dispatch_location || "",
    directDispatchDetails: row.direct_dispatch_details || "",
    paymentAttachmentUrl: row.payment_attachment_url || "",
    srnAttachmentUrl: row.srn_attachment_url || "",
    remarks: row.remarks || "",
    invoicedAt: formatDateTime(row.invoiced_at),
    plannedAt: row.make_invoice_planned,
    planned: formatDateTime(row.make_invoice_planned),
    items: (row.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code, installation: it.installation })),
    rawItems: row.items || [],
  }
}

// Maps a History row from /api/otp-supabase/make-invoice (an
// otp_make_invoice row, joined to its parent otp_orders +
// otp_pre_invoice_queue) into the UI field names make-invoice/page.tsx
// expects.
export function mapMakeInvoiceHistoryRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const queue = row.queue || {}

  return {
    id: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: queue.quotation_number || order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    billingAddress: order.billing_address || "",
    shippingAddress: order.shipping_address || "",
    paymentMode: order.payment_mode || "",
    paymentTerms: order.payment_terms_days || 0,
    transportMode: order.transport_mode || "",
    destination: order.destination || "",
    poNumber: order.po_number || "",
    quotationCopy: order.quotation_copy || "",
    acceptanceCopy: order.acceptance_file_upload || "",
    totalOrderQty: order.total_qty || 0,
    amount: order.amount_with_tax || 0,

    invoiceNumber: row.invoice_number || "",
    invoiceDate: row.invoice_date || "",
    invoiceUploadUrl: row.invoice_upload_url || "",
    ewayBillNumber: row.eway_bill_number || "",
    ewayBillUploadUrl: row.eway_bill_upload_url || "",
    totalBillAmount: row.total_bill_amount ?? "",
    transportId: row.transport_id || "",
    gstNumber: row.gst_number || "",
    vehicleNumber: row.vehicle_number || "",
    paymentAttachmentUrl: row.payment_attachment_url || "",
    srnAttachmentUrl: row.srn_attachment_url || "",
    calibrationRequired: queue.calibration_required === true ? "YES" : queue.calibration_required === false ? "NO" : "",
    calibrationType: queue.calibration_type || "",
    dispatchLocation: queue.dispatch_location || "",
    directDispatchDetails: queue.direct_dispatch_details || "",
    invoicedAt: formatDateTime(queue.invoiced_at),
    remarks: row.remarks || "",
    createdBy: row.created_by || "",
    // Set only when an admin edited the invoice from History (Database/89); blank otherwise.
    updatedBy: row.updated_by || "",
    updatedAt: row.updated_by ? formatDateTime(row.updated_at) : "",
    planned: formatDateTime(queue.make_invoice_planned),
    actual: formatDateTime(row.created_at),

    items: (row.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code, installation: it.installation })),
    rawItems: row.items || [],
  }
}

// The Cert. Hardcopy request captured at Pre-Invoice (see Database/84), as the
// three UI columns Calibration Certificate and Certi. Hardcopy both show.
export function mapHardcopyRequestToUI(queue: any) {
  return {
    certHardcopyRequired: queue?.cert_hardcopy_required === true ? "YES" : queue?.cert_hardcopy_required === false ? "NO" : "",
    hardcopyDeliveryType: queue?.hardcopy_delivery_type || "",
    hardcopyDeliveryAddress: queue?.hardcopy_delivery_address || "",
  }
}

// Maps a Pending row from /api/otp-supabase/calibration (an
// otp_make_invoice row, joined to its parent otp_orders) into the UI field
// names calibration/page.tsx expects.
export function mapCalibrationPendingRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}

  return {
    id: row.id,
    makeInvoiceId: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    invoiceNumber: row.invoice_number || "",
    invoiceDate: row.invoice_date || "",
    invoiceCopyUrl: row.invoice_upload_url || "",
    calibrationType: row.queue?.calibration_type || "",
    ...mapHardcopyRequestToUI(row.queue),
    plannedAt: row.calibration_planned,
    planned: formatDateTime(row.calibration_planned),
    items: (row.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code })),
    rawItems: row.items || [],
  }
}

// Maps a History row from /api/otp-supabase/calibration (an
// otp_calibration_certificate row, joined to its parent otp_orders +
// otp_make_invoice) into the UI field names calibration/page.tsx expects.
export function mapCalibrationHistoryRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const makeInvoice = row.makeInvoice || {}

  return {
    id: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    invoiceNumber: makeInvoice.invoice_number || "",
    invoiceDate: makeInvoice.invoice_date || "",
    invoiceCopyUrl: makeInvoice.invoice_upload_url || "",
    calibrationType: makeInvoice.queue?.calibration_type || "",
    ...mapHardcopyRequestToUI(makeInvoice.queue),

    certificateNumber: row.certificate_number || "",
    certificateType: row.certificate_type || "",
    certificateUploadUrl: row.certificate_upload_url || "",
    remarks: row.remarks || "",
    createdBy: row.created_by || "",
    planned: formatDateTime(makeInvoice.calibration_planned),
    actual: formatDateTime(row.created_at),
    // Edit Certificate (Database/91): needs saved certificate details and no hardcopy PDF yet.
    hasSnapshot: !!row.has_snapshot,
    hardcopyGenerated: !!row.hardcopy_created_at,
    editedAt: row.certificate_edited_by ? formatDateTime(row.certificate_edited_at) : "",
    editedBy: row.certificate_edited_by || "",
    // WhatsApp softcopy (Database/93): blank until a message is sent successfully.
    whatsappStatus: row.whatsapp_sent_status || "",
    whatsappSentAt: row.whatsapp_sent_status ? formatDateTime(row.whatsapp_sent_at) : "",
    whatsappError: row.whatsapp_sent_status ? "" : row.whatsapp_error || "",

    items: (makeInvoice.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code })),
    rawItems: makeInvoice.items || [],
  }
}

// Maps a row from /api/otp-supabase/certi-hardcopy (status=pending|history): an
// otp_calibration_certificate row joined to its order, make-invoice and queue
// (Database/84). Both tabs have the same shape; `actual` / `hardcopyPdfUrl` are
// only set once the hardcopy PDF has been generated.
export function mapCertiHardcopyRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const makeInvoice = row.makeInvoice || {}

  return {
    id: row.id,
    calibrationId: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    invoiceNumber: makeInvoice.invoice_number || "",
    invoiceDate: makeInvoice.invoice_date || "",
    invoiceCopyUrl: makeInvoice.invoice_upload_url || "",
    calibrationType: makeInvoice.queue?.calibration_type || "",
    ...mapHardcopyRequestToUI(makeInvoice.queue),
    certificateNumber: row.certificate_number || "",
    certificateUploadUrl: row.certificate_upload_url || "",
    plannedAt: row.hardcopy_planned,
    planned: formatDateTime(row.hardcopy_planned),
    actual: formatDateTime(row.hardcopy_created_at),
    hardcopyPdfUrl: row.hardcopy_pdf_url || "",

    items: (makeInvoice.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code })),
    rawItems: makeInvoice.items || [],
  }
}

// Maps a row from /api/otp-supabase/credit-note (status=pending|history) —
// a plain otp_credit_note row, no parent join needed (company/PO/CRM are
// denormalized onto the row itself at creation time — see
// Database/60_credit_note.sql). Same shape for both tabs; `actual`/
// `submittedBy` are only meaningful once status='completed'.
export function mapCreditNoteRowToUI(row: any): any {
  if (!row) return {}

  const items = row.items || []
  return {
    id: row.id,
    invoiceNumber: row.invoice_number || "",
    companyName: row.company_name || "",
    poNumber: row.po_number || "",
    crmName: row.crm_name || "",
    orderLocation: row.order_location || "",
    orderNos: Array.from(new Set(items.map((it: any) => it.order_no).filter(Boolean))).join(", "),
    status: row.status || "pending",
    remarks: row.remarks || "",
    createdBy: row.created_by || "",
    submittedBy: row.submitted_by || "",
    timestamp: formatDateTime(row.created_at),
    actual: formatDateTime(row.submitted_at),

    items: items.map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code })),
    rawItems: items,
  }
}

// Maps a Pending row from /api/otp-supabase/packaging-transport (an
// otp_make_invoice row, joined to its parent otp_orders — the pending
// source table, since no otp_packaging_transport row exists yet) into the
// UI field names packaging-transport/page.tsx expects. Packaging and
// Transport branches directly off Make Invoice, in parallel with
// Calibration Certificate — not chained after it.
//
// Two shapes can land here (see
// Database/39_packaging_transport_draft_save.sql):
// - a "fresh" otp_make_invoice row (never opened/saved here yet) —
//   detected by the ABSENCE of `make_invoice_id` (only otp_packaging_
//   transport rows carry that column on themselves).
// - a "draft" otp_packaging_transport row (status='draft' — Before/After
//   Photo already saved, rest of the form not yet submitted) — carries
//   its own `make_invoice_id` plus a nested `makeInvoice`.
export function mapPackagingTransportPendingRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  // Draft = docs saved (Pending Dispatch); the Pending (Packaging) view has no `status` column. Its id is the
  // wave's id, and the invoice fields may be empty (wave not invoiced yet).
  const isDraft = row.status === "draft"
  const makeInvoice = isDraft ? row.makeInvoice || {} : row
  const queueId = isDraft ? row.pre_invoice_queue_id : row.id
  const items = makeInvoice.items || row.queue?.items

  return {
    id: queueId,
    queueId,
    makeInvoiceId: row.make_invoice_id || null,
    packagingTransportId: isDraft ? row.id : undefined,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    priority: order.priority === "urgent" ? "urgent" : "regular",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    invoiceNumber: makeInvoice.invoice_number || "",
    invoiceDate: makeInvoice.invoice_date || "",
    invoiceCopyUrl: makeInvoice.invoice_upload_url || "",
    isDraft,
    // Pre-fill for the process form's Transport Mode select — from the
    // live order (never overwritten there), not this row (which only ever
    // saves a mode once Final-submitted — see packaging-transport/route.ts).
    transportMode: order.transport_mode || "",
    beforePhotoUrls: row.before_photo_urls || [],
    afterPhotoUrls: row.after_photo_urls || [],
    // A draft row can already carry submitted dispatch data (an order sent
    // back from the removed Bilty Upload stage, Database/65) — the process
    // form prefills from these instead of starting blank.
    draftTransportMode: isDraft ? row.transport_mode || "" : "",
    draftFieldValues: isDraft
      ? (Object.fromEntries(
          (Object.keys(FIELD_DB_COLUMN) as FieldKey[])
            .filter((k) => k !== "receiving_copy_url")
            .map((k) => {
              const v = row[FIELD_DB_COLUMN[k]]
              return [k, v === null || v === undefined ? "" : k === "event_datetime" ? toDatetimeLocal(v) : String(v)]
            })
            .filter(([, v]) => v !== "")
        ) as Partial<Record<FieldKey, string>>)
      : {},
    draftReceivingCopyUrl: isDraft ? row.receiving_copy_url || "" : "",
    draftRemarks: isDraft ? row.transporter_remarks || "" : "",
    draftDispatchStatus: isDraft ? row.dispatch_status || "okay" : "okay",
    draftNotOkReason: isDraft ? row.not_ok_reason || "" : "",
    draftFreightCharge: isDraft && row.freight_charge != null ? String(row.freight_charge) : "",
    draftHamaliCharge: isDraft && row.hamali_charge != null ? String(row.hamali_charge) : "",
    draftParkingCharge: isDraft && row.parking_charge != null ? String(row.parking_charge) : "",
    draftBiltyUploadUrls: isDraft ? row.bilty_upload_urls || [] : [],
    plannedAt: makeInvoice.packaging_transport_planned,
    planned: formatDateTime(makeInvoice.packaging_transport_planned),
    items: (items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code })),
    rawItems: items || [],
  }
}

// Maps a History row from /api/otp-supabase/packaging-transport (an
// otp_packaging_transport row, joined to its parent otp_orders +
// otp_make_invoice) into the UI field names packaging-transport/page.tsx
// expects.
export function mapPackagingTransportHistoryRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const makeInvoice = row.makeInvoice || {}

  return {
    id: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    invoiceNumber: makeInvoice.invoice_number || "",
    invoiceDate: makeInvoice.invoice_date || "",
    invoiceCopyUrl: makeInvoice.invoice_upload_url || "",

    beforePhotoUrls: row.before_photo_urls || [],
    afterPhotoUrls: row.after_photo_urls || [],
    transportMode: row.transport_mode || "",
    receivingCopyUrl: row.receiving_copy_url || "",
    transporterName: row.transporter_name || "",
    transporterContact: row.transporter_contact || "",
    transporterRemarks: row.transporter_remarks || "",
    expenseAmount: row.expense_amount ?? "",
    modeDetails: buildDispatchModeDetails(row),
    freightCharge: row.freight_charge ?? "",
    hamaliCharge: row.hamali_charge ?? "",
    parkingCharge: row.parking_charge ?? "",
    biltyUploadUrls: row.bilty_upload_urls || [],
    dispatchStatus: row.dispatch_status || "okay",
    notOkReason: row.not_ok_reason || "",
    createdBy: row.created_by || "",
    planned: formatDateTime(makeInvoice.packaging_transport_planned),
    // updated_at (not created_at) — the same otp_packaging_transport row is
    // reused across the draft -> final two-step save, so created_at is the
    // draft's timestamp, not when the stage was actually completed.
    actual: formatDateTime(row.updated_at),

    items: (makeInvoice.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code })),
    rawItems: makeInvoice.items || [],
  }
}

// Maps a Pending row from /api/otp-supabase/delivery-report (an
// otp_packaging_transport row, joined to its parent otp_orders +
// otp_make_invoice — the pending source table, since no
// otp_delivery_report row exists yet) into the UI field names
// delivery-report/page.tsx expects.
export function mapDeliveryReportPendingRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const makeInvoice = row.makeInvoice || {}

  return {
    id: row.id,
    packagingTransportId: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    invoiceNumber: makeInvoice.invoice_number || "",
    transportMode: row.transport_mode || "",
    transporterName: row.transporter_name || "",
    receivingCopyUrl: row.receiving_copy_url || "",
    biltyNumber: row.reference_no || "",
    plannedAt: row.delivery_report_planned,
    planned: formatDateTime(row.delivery_report_planned),
    items: (makeInvoice.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code })),
    rawItems: makeInvoice.items || [],
  }
}

// Maps a History row from /api/otp-supabase/delivery-report (an
// otp_delivery_report row, joined to its parent otp_orders +
// otp_packaging_transport + otp_make_invoice) into the UI field names
// delivery-report/page.tsx expects.
export function mapDeliveryReportHistoryRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const packagingTransport = row.packagingTransport || {}
  const makeInvoice = packagingTransport.makeInvoice || {}

  return {
    id: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    invoiceNumber: makeInvoice.invoice_number || "",
    transportMode: packagingTransport.transport_mode || "",
    transporterName: packagingTransport.transporter_name || "",
    receivingCopyUrl: packagingTransport.receiving_copy_url || "",

    materialReceived: row.material_received || "",
    sitePersonName: row.site_person_name || "",
    clientContactNumber: row.contact_number || "",
    createdBy: row.created_by || "",
    // the history view still sends this under its name from before Database/107
    planned: formatDateTime(packagingTransport.client_confirmation_planned),
    actual: formatDateTime(row.created_at),

    items: (makeInvoice.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code })),
    rawItems: makeInvoice.items || [],
  }
}

// Maps a row from /api/otp-supabase/indent-creation (an otp_indent_creation
// row, joined to its parent otp_orders) into the UI field names
// indent-creation/page.tsx expects. Same shape across all 3 tabs (Pending /
// Material Received / History) — which tab a row belongs to is derived
// purely from indent_created_at / material_received being null or not
// (see indent-creation/route.ts GET), not stored as its own status field.
export function mapIndentCreationRowToUI(row: any): any {
  if (!row) return {}

  const order = row.order || {}
  const items = row.items || []
  // Same planned dates as the dashboard (Database/114): the indent is due the day Packing List sends the shortage,
  // its material the lead time after the indent. No lead time saved = no planned date.
  const plannedAt = !row.indent_created_at
    ? row.created_at
    : row.receiving_lead_time != null
      ? new Date(new Date(row.indent_created_at).getTime() + Number(row.receiving_lead_time) * 86400000).toISOString()
      : null

  return {
    id: row.id,
    indentId: row.id,
    orderId: order.id || row.order_id,
    orderNo: order.order_no || "",
    quotationNo: order.quotation_number || "",
    timestamp: formatDateTime(order.created_at),
    companyName: order.company_name || "",
    crmName: order.crm_name || "",
    orderLocation: order.order_location || "",
    priority: order.priority === "urgent" ? "urgent" : "regular",
    accessories: (order.items_accessories || []).map((a: any) => `${a.item_name} x${a.quantity}`).join(", "),
    contactPersonName: order.contact_person || "",
    contactNumber: order.phone_number || "",
    quotationCopy: order.quotation_copy || "",

    indentCreationFor: row.indent_creation_for || row.customer_wants_material_as || "",
    packedByName: row.packedByName || {},
    orderItemSummary: summarizeOrderItems(order.items, row.packedByName),
    orderItemsRaw: order.items || [],
    createdBy: row.created_by || "",
    warehouseLocation: row.warehouse_location || "",
    receivingLeadTime: row.receiving_lead_time ?? "",
    inventoryPhotoUrl: row.inventory_photo_url || "",
    remarks: row.remarks || "",
    indentCreatedAt: formatDateTime(row.indent_created_at),
    // PFMS makes one indent per item (IN-123A, IN-123B...).
    pfmsIndentNos: (row.pfms_indent_nos || []) as string[],
    // In Material Receiving but PFMS never accepted it -> Retry.
    pfmsFailed: !!row.indent_created_at && !row.material_received && !row.pfms_indent_nos?.length,
    pfmsError: row.pfms_error || "",

    materialReceived: row.material_received || "",
    materialReceivedBy: row.material_received_by || "",
    materialReceivedAt: formatDateTime(row.material_received_at),

    plannedAt,
    planned: formatDateTime(plannedAt),
    actual: row.material_received ? formatDateTime(row.material_received_at) : formatDateTime(row.indent_created_at),

    items: items.map((it: any) => ({ name: it.item_name, qty: it.qty, itemCode: it.item_code })),
    rawItems: items,
  }
}



// Orders can be marked Urgent only 9 AM-4 PM IST (server enforces it; the UI just disables the option).
export const URGENT_WINDOW_MSG = "Orders can be marked Urgent only between 9 AM and 4 PM IST"
export const urgentAllowedNow = () => {
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "numeric", hourCycle: "h23" }).format(new Date()))
  return h >= 9 && h < 16
}
