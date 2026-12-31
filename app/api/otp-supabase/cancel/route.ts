import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { parseHistoryParams, applyHistoryFilters, pageJson } from "@/lib/history-filters"
import { requestAccess } from "@/lib/request-access"
import { releaseWaveReservations } from "@/lib/ims-reservation"

// Order Cancel — pulls an order out of whichever stage(s) it is
// CURRENTLY pending in. Reuses the "planned date IS NOT NULL + no
// matching child row = Pending" invariant every stage already runs on
// instead of a parallel per-table status. See
// Database/41_otp_order_cancel.sql for the full design note — no cascade
// logic is needed since the pipeline is strictly sequential PER WAVE, but
// a single order can have several independent waves (partial shipments)
// each sitting at a different stage at the same time — that's why more
// than one checkbox can legitimately show up together.
const STAGE_LABELS: Record<string, string> = {
  order_acceptable: "Order Acceptable",
  proforma_invoice: "Pro-Forma Invoice",
  debit_note: "Delivery Note",
  check_inventory: "Packing List",
  indent_creation: "Indent Creation",
  pre_invoice: "Pre-Invoice",
  debit_note_for_invoice: "Delivery Note (Inv.)",
  make_invoice: "Make Invoice",
  calibration: "Calibration Certificate",
  packaging_transport: "Packaging and Dispatch",
}

// Item shape is inconsistent across tables (item_name/name,
// qty/quantity/indented_qty) — normalize to {name, qty} for the cancel
// form's Item List button.
function normalizeItems(raw: any[]): { name: string; qty: number | string }[] {
  return (raw || []).map((it: any) => ({
    name: it.item_name || it.name || "",
    qty: it.qty ?? it.quantity ?? it.indented_qty ?? "",
  }))
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const orderNo = searchParams.get("orderNo")

    const supabase = getSupabaseAdmin()

    if (!orderNo && searchParams.has("page")) {
      // Server-paged History (hooks/use-server-history.ts): one page per request, search /
      // CRM filter / access rules applied in SQL on otp_v_order_cancel_history.
      const p = parseHistoryParams(searchParams, [], await requestAccess(request))
      const { data, error, count } = await applyHistoryFilters(
        supabase.from("otp_v_order_cancel_history").select("*", { count: "exact" }),
        p, { skipCrmAccess: true }
      )
        .order("cancelled_at", { ascending: false })
        .order("id")
        .range(p.offset, p.to)
      if (error) throw error
      return pageJson(data, count, p)
    }

    if (!orderNo) {
      // The cancel log is server-paged only (?page=, see lib/history-filters.ts).
      return NextResponse.json({ success: false, error: "orderNo or page is required" }, { status: 400 })
    }

    const { data: order, error: orderError } = await supabase
      .from("otp_orders")
      .select("*")
      .eq("order_no", orderNo.trim())
      .maybeSingle()
    if (orderError) throw orderError
    if (!order) {
      return NextResponse.json({ success: false, error: "Order not found" }, { status: 404 })
    }

    const orderItems = normalizeItems(order.items || [])
    const pendingStages: { key: string; label: string; items: { name: string; qty: number | string }[] }[] = []

    // 1. Order Acceptable
    if (order.order_acceptable_planned) {
      const { data: oaRow } = await supabase
        .from("otp_orders_acceptable")
        .select("id")
        .eq("order_id", order.id)
        .maybeSingle()
      if (!oaRow) pendingStages.push({ key: "order_acceptable", label: STAGE_LABELS.order_acceptable, items: orderItems })
    }

    // Order Acceptable's own child row — feeds proforma_invoice, debit_note, check_inventory.
    const { data: oaProcessedRow } = await supabase
      .from("otp_orders_acceptable")
      .select("proforma_invoice_planned, debit_note_planned, check_inventory_planned")
      .eq("order_id", order.id)
      .maybeSingle()

    if (oaProcessedRow) {
      // 2. Pro-Forma Invoice
      if (oaProcessedRow.proforma_invoice_planned) {
        const { data: row } = await supabase.from("otp_proforma_invoice").select("id").eq("order_id", order.id).maybeSingle()
        if (!row) pendingStages.push({ key: "proforma_invoice", label: STAGE_LABELS.proforma_invoice, items: orderItems })
      }
      // 3. Delivery Note
      if (oaProcessedRow.debit_note_planned) {
        const { data: row } = await supabase.from("otp_debit_note").select("id").eq("order_id", order.id).maybeSingle()
        if (!row) pendingStages.push({ key: "debit_note", label: STAGE_LABELS.debit_note, items: orderItems })
      }
      // 4. Check Inventory
      if (oaProcessedRow.check_inventory_planned) {
        const { data: row } = await supabase.from("otp_check_inventory").select("id").eq("order_id", order.id).maybeSingle()
        if (!row) pendingStages.push({ key: "check_inventory", label: STAGE_LABELS.check_inventory, items: orderItems })
      }
    }

    // 5. Indent Creation — an otp_indent_creation row still awaiting its
    // Material Received answer, OR outstanding otp_check_inventory_shortage
    // ledger rows (a repeat shortage looping back through Packing List).
    const { data: indentRows } = await supabase
      .from("otp_indent_creation")
      .select("items")
      .eq("order_id", order.id)
      .is("material_received", null)
    const { data: shortageRows } = await supabase
      .from("otp_check_inventory_shortage")
      .select("item_name, shortage_qty")
      .eq("order_id", order.id)
      .eq("status", "pending")

    const indentItems = (indentRows || []).flatMap((r: any) => r.items || []).map((it: any) => ({ name: it.item_name, qty: it.qty }))
    const shortageItems = (shortageRows || []).map((r: any) => ({ name: r.item_name, qty: r.shortage_qty }))
    if (indentItems.length > 0 || shortageItems.length > 0) {
      pendingStages.push({
        key: "indent_creation",
        label: STAGE_LABELS.indent_creation,
        items: [...indentItems, ...shortageItems],
      })
    }

    // 6. Pre-Invoice — row-based, one per wave.
    const { data: pendingWaves } = await supabase
      .from("otp_pre_invoice_queue")
      .select("id, items")
      .eq("order_id", order.id)
      .eq("status", "pending")
    if (pendingWaves && pendingWaves.length > 0) {
      pendingStages.push({
        key: "pre_invoice",
        label: STAGE_LABELS.pre_invoice,
        items: normalizeItems(pendingWaves.flatMap((w: any) => w.items || [])),
      })
    }

    // Invoiced waves feed debit_note_for_invoice / make_invoice.
    const { data: invoicedWaves } = await supabase
      .from("otp_pre_invoice_queue")
      .select("id, items, debit_note_planned, make_invoice_planned")
      .eq("order_id", order.id)
      .eq("status", "invoiced")

    if (invoicedWaves && invoicedWaves.length > 0) {
      const waveIds = invoicedWaves.map((w: any) => w.id)

      const { data: dniRows } = await supabase.from("otp_debit_note_for_invoice").select("pre_invoice_queue_id").in("pre_invoice_queue_id", waveIds)
      const dniDoneIds = (dniRows || []).map((r: any) => r.pre_invoice_queue_id)
      const dniPendingWaves = invoicedWaves.filter((w: any) => w.debit_note_planned && !dniDoneIds.includes(w.id))
      // 7. Delivery Note (Inv.)
      if (dniPendingWaves.length > 0) {
        pendingStages.push({
          key: "debit_note_for_invoice",
          label: STAGE_LABELS.debit_note_for_invoice,
          items: normalizeItems(dniPendingWaves.flatMap((w: any) => w.items || [])),
        })
      }

      const { data: miRows } = await supabase.from("otp_make_invoice").select("id, pre_invoice_queue_id").in("pre_invoice_queue_id", waveIds)
      const miDoneWaveIds = (miRows || []).map((r: any) => r.pre_invoice_queue_id)
      const miPendingWaves = invoicedWaves.filter((w: any) => w.make_invoice_planned && !miDoneWaveIds.includes(w.id))
      // 8. Make Invoice
      if (miPendingWaves.length > 0) {
        pendingStages.push({
          key: "make_invoice",
          label: STAGE_LABELS.make_invoice,
          items: normalizeItems(miPendingWaves.flatMap((w: any) => w.items || [])),
        })
      }
    }

    // Make Invoice rows feed calibration / packaging_transport.
    const { data: makeInvoiceRows } = await supabase
      .from("otp_make_invoice")
      .select("id, items, calibration_planned, packaging_transport_planned")
      .eq("order_id", order.id)

    if (makeInvoiceRows && makeInvoiceRows.length > 0) {
      const miIds = makeInvoiceRows.map((r: any) => r.id)
      const itemsByMiId = new Map(makeInvoiceRows.map((r: any) => [r.id, r.items || []]))

      const { data: calRows } = await supabase.from("otp_calibration_certificate").select("make_invoice_id").in("make_invoice_id", miIds)
      const calDoneIds = (calRows || []).map((r: any) => r.make_invoice_id)
      const calibrationPendingRows = makeInvoiceRows.filter((r: any) => r.calibration_planned && !calDoneIds.includes(r.id))
      // 9. Calibration Certificate
      if (calibrationPendingRows.length > 0) {
        pendingStages.push({
          key: "calibration",
          label: STAGE_LABELS.calibration,
          items: normalizeItems(calibrationPendingRows.flatMap((r: any) => r.items || [])),
        })
      }

      const { data: ptRows } = await supabase
        .from("otp_packaging_transport")
        .select("id, make_invoice_id, status")
        .in("make_invoice_id", miIds)
      const draftPt = (ptRows || []).filter((r: any) => r.status === "draft")
      const ptSubmittedIds = (ptRows || []).filter((r: any) => r.status === "submitted").map((r: any) => r.make_invoice_id)
      const packagingTransportPendingRows = makeInvoiceRows.filter(
        (r: any) => r.packaging_transport_planned && !ptSubmittedIds.includes(r.id)
      )
      // 10. Packaging and Transport
      if (draftPt.length > 0 || packagingTransportPendingRows.length > 0) {
        const draftMiIds = draftPt.map((r: any) => r.make_invoice_id)
        const relevantItems = [...packagingTransportPendingRows.map((r: any) => r.id), ...draftMiIds]
        pendingStages.push({
          key: "packaging_transport",
          label: STAGE_LABELS.packaging_transport,
          items: normalizeItems(relevantItems.flatMap((id: string) => itemsByMiId.get(id) || [])),
        })
      }

    }

    return NextResponse.json({
      success: true,
      order: {
        id: order.id,
        order_no: order.order_no,
        company_name: order.company_name,
        quotation_number: order.quotation_number,
      },
      pendingStages,
    })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/cancel exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

export async function POST(request: Request) {
  try {
    const { actorName } = await requestAccess(request)
    const body = await request.json()
    const { orderNo, selectedStages, cancelReason } = body as {
      orderNo: string
      selectedStages: string[]
      cancelReason: string
    }

    if (!orderNo || !Array.isArray(selectedStages) || selectedStages.length === 0) {
      return NextResponse.json({ success: false, error: "orderNo and at least one selected stage are required" }, { status: 400 })
    }
    if (!cancelReason || !cancelReason.trim()) {
      return NextResponse.json({ success: false, error: "Cancel reason is required" }, { status: 400 })
    }

    const supabase = getSupabaseAdmin()

    const { data: order, error: orderError } = await supabase
      .from("otp_orders")
      .select("id, order_no")
      .eq("order_no", orderNo.trim())
      .maybeSingle()
    if (orderError) throw orderError
    if (!order) {
      return NextResponse.json({ success: false, error: "Order not found" }, { status: 404 })
    }

    const cancelledRows: { key: string; label: string }[] = []

    for (const stageKey of selectedStages) {
      switch (stageKey) {
        case "order_acceptable": {
          await supabase.from("otp_orders").update({ order_acceptable_planned: null }).eq("id", order.id)
          break
        }
        case "proforma_invoice": {
          await supabase.from("otp_orders_acceptable").update({ proforma_invoice_planned: null }).eq("order_id", order.id)
          break
        }
        case "debit_note": {
          await supabase.from("otp_orders_acceptable").update({ debit_note_planned: null }).eq("order_id", order.id)
          break
        }
        case "check_inventory": {
          await supabase.from("otp_orders_acceptable").update({ check_inventory_planned: null }).eq("order_id", order.id)
          break
        }
        case "indent_creation": {
          // 'cancelled' (not 'resolved'): the qty stays accounted for, so Packing List does not ask for it again (Database/115).
          const { error: indentError } = await supabase
            .from("otp_indent_creation")
            .update({ material_received: "Cancelled", material_received_by: actorName, material_received_at: new Date().toISOString() })
            .eq("order_id", order.id)
            .is("material_received", null)
          if (indentError) throw indentError
          const { error: ledgerError } = await supabase.from("otp_check_inventory_shortage").update({ status: "cancelled" }).eq("order_id", order.id).eq("status", "pending")
          if (ledgerError) throw ledgerError
          break
        }
        case "pre_invoice": {
          const { data: cancelling } = await supabase.from("otp_pre_invoice_queue").select("id, source_id").eq("order_id", order.id).eq("status", "pending")
          await supabase.from("otp_pre_invoice_queue").update({ status: "cancelled" }).eq("order_id", order.id).eq("status", "pending")
          // Cancelled units are back on the shelf: their serials can be packed again.
          const sources = (cancelling || []).map((w: any) => w.source_id).filter(Boolean)
          if (sources.length > 0) await supabase.from("otp_item_serials").delete().in("check_inventory_id", sources)
          // The cancelled waves' reserved stock goes back to free in IMS.
          await releaseWaveReservations((cancelling || []).map((w: any) => w.id))
          break
        }
        case "debit_note_for_invoice": {
          await supabase.from("otp_pre_invoice_queue").update({ debit_note_planned: null }).eq("order_id", order.id).eq("status", "invoiced")
          break
        }
        case "make_invoice": {
          await supabase.from("otp_pre_invoice_queue").update({ make_invoice_planned: null }).eq("order_id", order.id).eq("status", "invoiced")
          // docs-only packaging drafts of waves that never got an invoice
          await supabase.from("otp_packaging_transport").delete().eq("order_id", order.id).eq("status", "draft").is("make_invoice_id", null)
          break
        }
        case "calibration": {
          await supabase.from("otp_make_invoice").update({ calibration_planned: null }).eq("order_id", order.id)
          break
        }
        case "packaging_transport": {
          // A draft row (photos-only, not yet submitted) doesn't depend on
          // packaging_transport_planned to show up in Pending — it has to
          // be removed outright, see app/api/otp-supabase/packaging-transport/route.ts.
          await supabase.from("otp_packaging_transport").delete().eq("order_id", order.id).eq("status", "draft")
          await supabase.from("otp_make_invoice").update({ packaging_transport_planned: null }).eq("order_id", order.id)
          break
        }
        default:
          continue
      }

      const label = STAGE_LABELS[stageKey] || stageKey
      cancelledRows.push({ key: stageKey, label })
    }

    if (cancelledRows.length === 0) {
      return NextResponse.json({ success: false, error: "No valid stages were cancelled" }, { status: 400 })
    }

    const { data: logRows, error: logError } = await supabase
      .from("otp_order_cancel")
      .insert(
        cancelledRows.map((s) => ({
          order_id: order.id,
          order_no: order.order_no,
          stage_key: s.key,
          stage_label: s.label,
          cancel_reason: cancelReason.trim(),
          cancelled_by: actorName,
        }))
      )
      .select()
    if (logError) throw logError

    return NextResponse.json({ success: true, data: logRows })
  } catch (err: any) {
    console.error("POST /api/otp-supabase/cancel exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}
