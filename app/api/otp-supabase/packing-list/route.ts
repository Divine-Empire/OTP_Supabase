import { NextResponse } from "next/server"
import { getSupabaseAdmin } from "@/lib/supabase"
import { subGodownFor } from "@/lib/locations"
import { syncWaveReservation } from "@/lib/ims-reservation"
import { parseHistoryParams, applyHistoryFilters, pageJson , crmFacet } from "@/lib/history-filters"
import { requestAccess, scopeRowsByAccess } from "@/lib/request-access"
import { fetchPackedByOrder, orderHeadroom } from "@/lib/packed-qty"
import { createTimer } from "@/lib/server-timing"
import { urgentAllowedNow, URGENT_WINDOW_MSG } from "@/lib/otp-utils"

// otp_orders.items only carries {item_name, quantity} — it was populated
// straight from lto_enquiry_items/lto_lead_items, neither of which track an
// item_code. The QR-scan compare step needs item_code (a name match would be
// fragile — see the Purchase-FMS-Supabase item-master duplicate/typo issues
// found earlier), so resolve it here via lto_items, which lives in the same
// database as otp_orders and does have one. Best-effort: an item_name with
// no lto_items match just gets item_code: null and falls back to name
// matching in the UI.
// `renameRows` (lto_item_renames: item_code, old_name, new_name) can be passed in when the caller already
// loaded the table, saving one sequential round trip.
async function enrichOrderItemsWithCode(supabase: ReturnType<typeof getSupabaseAdmin>, rows: any[], renameRows?: any[]) {
  const allNames = new Set<string>()
  for (const r of rows) {
    for (const it of r.order?.items || []) {
      if (it?.item_name) allNames.add(it.item_name)
    }
  }
  if (allNames.size === 0) return rows

  // Names go in chunks (a long .in() list makes the request URL too long) and run in parallel;
  // a failed lookup is logged instead of silently leaving every item_code empty.
  const nameList = Array.from(allNames)
  const chunks: string[][] = []
  for (let i = 0; i < nameList.length; i += 80) chunks.push(nameList.slice(i, i + 80))
  const results = await Promise.all(chunks.map((chunk) => supabase.from("lto_items").select("item_name, item_code").in("item_name", chunk)))
  for (const r of results) if (r.error) console.error("packing-list: item_code lookup failed:", r.error.message)
  const masterItems = results.flatMap((r) => r.data || [])

  const codeByName = new Map(
    (masterItems || []).map((m: any) => [(m.item_name || "").trim().toLowerCase(), m.item_code])
  )
  // Orders created before an lto_items rename still carry the old name — resolve those codes too.
  const renamed = renameRows ?? (await supabase.from("lto_item_renames").select("item_code, old_name").in("old_name", nameList.slice(0, 500))).data
  for (const r of renamed || []) {
    const k = (r.old_name || "").trim().toLowerCase()
    if (!codeByName.has(k)) codeByName.set(k, r.item_code)
  }

  for (const r of rows) {
    if (!r.order?.items) continue
    r.order.items = r.order.items.map((it: any) => ({
      ...it,
      item_code: codeByName.get((it.item_name || "").trim().toLowerCase()) || null,
    }))
  }
  return rows
}

const nameKey = (name?: string | null) => (name || "").trim().toLowerCase()

// Items whose common (lto_item_commons.srn_required) must be packed with one serial per unit.
// Matched on name + code, else name, else code (a code can be shared by look-alike items).
type ItemRef = { item_name?: string | null; item_code?: string | null }
async function srnLookup(supabase: Supa, items: ItemRef[]): Promise<(it: ItemRef) => boolean> {
  const uniq = (xs: (string | null | undefined)[]) => Array.from(new Set(xs.filter(Boolean) as string[]))
  const chunks = (xs: string[]) => Array.from({ length: Math.ceil(xs.length / 80) }, (_, i) => xs.slice(i * 80, i * 80 + 80))
  const sel = "item_name, item_code, common:lto_item_commons(srn_required)"
  const results = await Promise.all([
    ...chunks(uniq(items.map((i) => i.item_name))).map((c) => supabase.from("lto_items").select(sel).in("item_name", c)),
    ...chunks(uniq(items.map((i) => i.item_code))).map((c) => supabase.from("lto_items").select(sel).in("item_code", c)),
  ])
  const byBoth = new Map<string, boolean>(), byName = new Map<string, boolean>(), byCode = new Map<string, boolean>()
  const put = (m: Map<string, boolean>, k: string, v: boolean) => m.set(k, (m.get(k) || false) || v)
  for (const r of results) {
    if (r.error) throw r.error
    for (const row of (r.data || []) as any[]) {
      const flag = !!(Array.isArray(row.common) ? row.common[0] : row.common)?.srn_required
      const code = (row.item_code || "").trim().toUpperCase()
      put(byBoth, `${nameKey(row.item_name)}|${code}`, flag)
      put(byName, nameKey(row.item_name), flag)
      if (code) put(byCode, code, flag)
    }
  }
  return (it) => {
    const code = (it.item_code || "").trim().toUpperCase()
    return byBoth.get(`${nameKey(it.item_name)}|${code}`) ?? byName.get(nameKey(it.item_name)) ?? (code ? byCode.get(code) : undefined) ?? false
  }
}

// Serial registry (otp_item_serials, Database/108): one (item, serial) pair can be packed only once across all orders.
const serialItemKey = (it: ItemRef) => (it.item_code || "").trim().toUpperCase() || (it.item_name || "").trim().toUpperCase()
const cleanSerials = (xs?: string[]) => (xs || []).map((s) => String(s).trim()).filter(Boolean)
const hasDupes = (xs: string[]) => new Set(xs.map((s) => s.toUpperCase())).size !== xs.length

// Serials of tracked items that another pack already holds -> readable messages (one indexed lookup).
async function serialConflicts(supabase: Supa, claims: { item_key: string; serial_key: string; serial_no: string }[]): Promise<string[]> {
  if (claims.length === 0) return []
  const { data, error } = await supabase
    .from("otp_item_serials")
    .select("item_key, serial_key, serial_no, order:otp_orders(order_no)")
    .in("item_key", Array.from(new Set(claims.map((c) => c.item_key))))
    .in("serial_key", claims.map((c) => c.serial_key))
  if (error) throw error
  const want = new Set(claims.map((c) => `${c.item_key}|${c.serial_key}`))
  return (data || [])
    .filter((r: any) => want.has(`${r.item_key}|${r.serial_key}`))
    .map((r: any) => `Serial ${r.serial_no} is already packed on order ${(Array.isArray(r.order) ? r.order[0] : r.order)?.order_no || "another order"}`)
}

// Cross-order "Released Stock" (see Database/55_otp_released_stock.sql) — qty
// freed up when a DIFFERENT order's Pre-Invoice step reduced its queued qty
// below what it originally had (e.g. "ship less now, give the rest to
// another order"). Purely informational here: a read-only hint attached to
// matching pending items by item_name, never auto-added to scanned_qty or
// subtracted from shortage_qty. Consumption (decrementing qty_remaining)
// happens in POST below, only once a scan actually reports finding the item.
async function fetchOpenReleasedStockByName(
  supabase: ReturnType<typeof getSupabaseAdmin>
): Promise<Map<string, { qty: number; fromOrderNo: string }[]>> {
  const byName = new Map<string, { qty: number; fromOrderNo: string }[]>()

  const { data, error } = await supabase
    .from("otp_released_stock")
    .select("item_name, qty_remaining, source:otp_orders(order_no)")
    .gt("qty_remaining", 0)
    .order("created_at", { ascending: true })
  if (error) {
    // 42P01 (direct Postgres) or PGRST205 (PostgREST's schema-cache lookup,
    // what Supabase's JS client actually surfaces for a missing table) —
    // Database/55_otp_released_stock.sql not applied yet. Degrade to "no
    // hints" instead of breaking Packing List's whole Pending tab while
    // that migration is pending.
    const code = (error as any).code
    const isMissingTable = code === "42P01" || code === "PGRST205" || /schema cache/i.test(error.message || "")
    if (isMissingTable) {
      console.warn("otp_released_stock table not found yet — skipping released-stock hints:", error.message)
      return byName
    }
    throw error
  }

  for (const row of (data || []) as any[]) {
    const key = nameKey(row.item_name)
    if (!key) continue
    if (!byName.has(key)) byName.set(key, [])
    byName.get(key)!.push({ qty: Number(row.qty_remaining) || 0, fromOrderNo: row.source?.order_no || "" })
  }
  return byName
}

// Per-item reconciliation: how much of each of this order's items has
// Packing List EVER accounted for so far (queued to Pre-Invoice across
// every past wave, sitting as outstanding shortage in the ledger, or
// sitting in a still-open Indent Creation row, or cancelled at that stage), compared against the
// order's LIVE item list right now. A quotation can be edited in
// Lead-To-Order even after order conversion (the Enquiry Tracker History
// edit modal has no is_order_received_status guard — see
// Database/53_indent_creation_repeatable.sql's header comment), which
// silently re-syncs otp_orders.items to the new quotation. This is what
// detects that drift: delta > 0 means the live order now expects MORE of
// that item than Packing List has ever dealt with (new item, or a qty
// increase); delta < 0 means the live order now expects LESS than what's
// already been processed (can't be auto-reconciled — see History's
// "over-resolved" flag below).
// PostgREST caps a plain select at 1000 rows — page through so a growing
// table can't be silently truncated (e.g. "ever scanned" orders reappearing
// as New). `build` must return a fresh, deterministically ordered query.
async function fetchAll(build: () => any): Promise<any[]> {
  const out: any[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < 1000) return out
  }
}

// `.in(column, ids)` for an id list of any size: 100 ids per request (keeps
// the URL short), each page-through'd by fetchAll.
async function fetchByIds(ids: string[], build: (chunk: string[]) => any): Promise<any[]> {
  const unique = Array.from(new Set(ids.filter(Boolean)))
  const out: any[] = []
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100)
    out.push(...(await fetchAll(() => build(chunk).order("id"))))
  }
  return out
}

type Accounted = { qty: Map<string, number>; name: Map<string, string>; released: Map<string, number> }

// The "accounted for" side of computeReconciliation for MANY orders at once:
// 3 queries per 100 orders instead of 3 per order (the per-order version made
// Packing List's Pending/History take 15-30s with only ~60 scanned orders).
async function loadAccounted(supabase: ReturnType<typeof getSupabaseAdmin>, orderIds: string[]) {
  const byOrder = new Map<string, Accounted>()
  const ids = Array.from(new Set(orderIds.filter(Boolean)))
  for (const id of ids) byOrder.set(id, { qty: new Map(), name: new Map(), released: new Map() })
  const add = (orderId: string, name: string | undefined, qty: number) => {
    const acc = byOrder.get(orderId)
    const key = nameKey(name)
    if (!acc || !key) return
    acc.qty.set(key, (acc.qty.get(key) || 0) + qty)
    if (!acc.name.has(key)) acc.name.set(key, name!)
  }

  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100))
  // Chunks run in parallel (they only add into the shared maps).
  await Promise.all(chunks.map(async (chunk) => {
    const [queues, ledgers, indents, releases] = await Promise.all([
      fetchAll(() => supabase.from("otp_pre_invoice_queue").select("id, order_id, items").in("order_id", chunk).order("id")),
      fetchAll(() =>
        supabase.from("otp_check_inventory_shortage").select("id, order_id, item_name, shortage_qty").in("order_id", chunk).in("status", ["pending", "cancelled"]).order("id")
      ),
      fetchAll(() =>
        supabase.from("otp_indent_creation").select("id, order_id, items").in("order_id", chunk).or("material_received.is.null,material_received.eq.Cancelled").order("id")
      ),
      // Qty freed by a CRM edit request and not yet taken by another order still counts as accounted for its source order (see diffsFor).
      fetchAll(() =>
        supabase.from("otp_released_stock").select("id, source_order_id, item_name, qty_remaining").in("source_order_id", chunk).eq("from_edit_request", true).order("id")
      ),
    ])
    for (const row of queues) for (const it of row.items || []) add(row.order_id, it.item_name, Number(it.qty) || 0)
    for (const row of ledgers) add(row.order_id, row.item_name, Number(row.shortage_qty) || 0)
    for (const row of indents) for (const it of row.items || []) add(row.order_id, it.item_name, Number(it.qty) || 0)
    for (const row of releases) {
      const acc = byOrder.get(row.source_order_id)
      const key = nameKey(row.item_name)
      if (acc && key) acc.released.set(key, (acc.released.get(key) || 0) + (Number(row.qty_remaining) || 0))
    }
  }))
  return byOrder
}

function diffsFor(
  acc: Accounted | undefined,
  liveItems: { item_name: string; quantity: number }[]
): { name: string; delta: number }[] {
  const accountedFor = acc?.qty || new Map<string, number>()
  const displayName = acc?.name || new Map<string, string>()

  const diffs: { name: string; delta: number }[] = []
  const liveKeys = new Set<string>()
  for (const it of liveItems || []) {
    const key = nameKey(it.item_name)
    if (!key) continue
    liveKeys.add(key)
    const gap = (Number(it.quantity) || 0) - (accountedFor.get(key) || 0)
    // Freed qty fills the gap, never beyond it: a later quotation cut in LTO must not count it twice.
    const delta = gap - Math.min(acc?.released.get(key) || 0, Math.max(0, gap))
    if (delta !== 0) diffs.push({ name: it.item_name, delta })
  }
  // An item removed from the quotation entirely isn't in liveItems at all,
  // but anything already accounted for it is now fully over-resolved.
  for (const [key, qty] of accountedFor) {
    if (!liveKeys.has(key) && qty > 0) diffs.push({ name: displayName.get(key)!, delta: -qty })
  }
  return diffs
}

type Supa = ReturnType<typeof getSupabaseAdmin>

// FIFO-consume open released stock for these item qtys (capped at qty_remaining; the consumer's own freed units first).
// strict: refuse if the pool is short. Units freed by another order's CRM edit request were that order's: it gets a
// fresh Indent for what was taken, so it can still be fulfilled against its quotation.
async function consumeReleased(supabase: Supa, consumerOrderId: string, wants: { item_name: string; qty: number }[], strict = false) {
  const need = new Map<string, number>()
  for (const w of wants) if (w.qty > 0) need.set(nameKey(w.item_name), (need.get(nameKey(w.item_name)) || 0) + w.qty)
  if (need.size === 0) return
  const { data, error } = await supabase
    .from("otp_released_stock")
    .select("id, item_name, item_code, qty_remaining, source_order_id, source_queue_id, from_edit_request")
    .gt("qty_remaining", 0)
    .order("created_at", { ascending: true })
  if (error) throw error
  const pool = new Map<string, any[]>()
  for (const row of data || []) {
    const k = nameKey(row.item_name)
    if (need.has(k)) pool.set(k, [...(pool.get(k) || []), row])
  }
  const updates: { id: string; qty_remaining: number }[] = []
  const owed: { row: any; take: number }[] = []
  for (const [k, want] of need) {
    let left = want
    const rows = (pool.get(k) || []).sort((x, y) => Number(y.source_order_id === consumerOrderId) - Number(x.source_order_id === consumerOrderId))
    for (const row of rows) {
      const take = Math.min(left, Number(row.qty_remaining) || 0)
      if (take <= 0) continue
      updates.push({ id: row.id, qty_remaining: Number(row.qty_remaining) - take })
      if (row.from_edit_request && row.source_order_id !== consumerOrderId) owed.push({ row, take })
      left -= take
    }
    if (strict && left > 0) throw new Error(`${k}: only ${want - left} free stock available, ${want} needed`)
  }
  await Promise.all(updates.map((u) => supabase.from("otp_released_stock").update({ qty_remaining: u.qty_remaining }).eq("id", u.id)))
  if (owed.length === 0) return
  const { data: queues, error: queueError } = await supabase.from("otp_pre_invoice_queue").select("id, source_id").in("id", owed.map((o) => o.row.source_queue_id))
  if (queueError) throw queueError
  const waveOf = new Map((queues || []).map((q: any) => [q.id, q.source_id]))
  const { error: indentError } = await supabase.from("otp_indent_creation").insert(
    owed.filter((o) => waveOf.get(o.row.source_queue_id)).map((o) => ({
      order_id: o.row.source_order_id,
      check_inventory_id: waveOf.get(o.row.source_queue_id),
      items: [{ item_code: o.row.item_code || "", item_name: o.row.item_name, qty: o.take }],
    }))
  )
  if (indentError) throw indentError
}

// Fresh shortage (an item NOT tracked by a ledger row from an earlier wave)
// for one scan wave: an item name never indented before for this order gets
// a real Indent Creation row (appended to this wave's own still-Pending
// indent row if it has one); one that was indented before goes to the
// ledger as its own episode instead. Shared by POST (new scan) and PATCH
// (History edit) so both route shortage identically.
async function routeFreshShortage(
  supabase: Supa,
  orderId: string,
  inventoryId: string,
  items: { item_code: string; item_name: string; shortage_qty: number }[],
  // Shortage being covered by a Stock Transfer from another godown. It goes to
  // the ledger (the order stays in Packing List's own Pending, to be scanned
  // again once the transferred stock lands) — never to Indent Creation.
  transferItems: { item_code: string; item_name: string; shortage_qty: number }[] = []
) {
  if (items.length === 0 && transferItems.length === 0) return

  const { data: pastIndentRows, error: pastIndentError } = await supabase
    .from("otp_indent_creation")
    .select("id, items, check_inventory_id, indent_created_at, material_received")
    .eq("order_id", orderId)
  if (pastIndentError) throw pastIndentError

  const alreadyIndentedNames = new Set<string>()
  for (const row of pastIndentRows || []) {
    for (const it of row.items || []) if (it?.item_name) alreadyIndentedNames.add(nameKey(it.item_name))
  }

  const trulyFresh = items.filter((it) => !alreadyIndentedNames.has(nameKey(it.item_name)))
  const indentedBefore = items.filter((it) => alreadyIndentedNames.has(nameKey(it.item_name)))

  if (trulyFresh.length > 0) {
    const newItems = trulyFresh.map((it) => ({ item_code: it.item_code, item_name: it.item_name, qty: it.shortage_qty }))
    const ownPending = (pastIndentRows || []).find(
      (r: any) => r.check_inventory_id === inventoryId && !r.indent_created_at && !r.material_received
    )
    const { error } = ownPending
      ? await supabase.from("otp_indent_creation").update({ items: [...(ownPending.items || []), ...newItems] }).eq("id", ownPending.id)
      : await supabase.from("otp_indent_creation").insert({ order_id: orderId, check_inventory_id: inventoryId, items: newItems })
    if (error) throw error
  }

  const toLedger = [...indentedBefore, ...transferItems]
  if (toLedger.length > 0) {
    const { error } = await supabase.from("otp_check_inventory_shortage").insert(
      toLedger.map((it) => ({
        order_id: orderId,
        check_inventory_id: inventoryId,
        item_code: it.item_code || "",
        item_name: it.item_name,
        shortage_qty: it.shortage_qty,
      }))
    )
    if (error) throw error
  }
}

// Downstream rows produced by each scan wave (otp_check_inventory row). A
// History row is editable only while ALL of them are still uncommitted:
// Pre-Invoice queue 'pending', Indent Creation still in its Pending tab,
// ledger rows still 'pending'. Merged queue rows (see
// Database/58_...sql) are found via merged_source_ids too.
async function loadWaveLinks(supabase: Supa, inventoryIds: string[]) {
  const links = new Map<string, { queues: any[]; indents: any[]; ledgers: any[] }>()
  for (const id of inventoryIds) links.set(id, { queues: [], indents: [], ledgers: [] })
  if (inventoryIds.length === 0) return links

  // Chunked: the id list appears twice in the queue filter, so 200 ids made a
  // ~15KB URL and the request failed outright (History 500). A queue row can
  // match several chunks via merged_source_ids — dedupe by id.
  const queueById = new Map<string, any>()
  const chunks: string[][] = []
  for (let i = 0; i < inventoryIds.length; i += 40) chunks.push(inventoryIds.slice(i, i + 40))
  await Promise.all(chunks.map(async (chunk) => {
    const idList = chunk.join(",")
    const [queueRes, indentRes, ledgerRes] = await Promise.all([
      supabase
        .from("otp_pre_invoice_queue")
        .select("id, status, items, source_id, merged_source_ids, edit_request")
        .or(`source_id.in.(${idList}),merged_source_ids.ov.{${idList}}`),
      supabase
        .from("otp_indent_creation")
        .select("id, items, check_inventory_id, indent_created_at, material_received")
        .in("check_inventory_id", chunk),
      supabase
        .from("otp_check_inventory_shortage")
        .select("id, item_name, item_code, shortage_qty, status, parent_id, check_inventory_id")
        .in("check_inventory_id", chunk),
    ])
    if (queueRes.error) throw queueRes.error
    if (indentRes.error) throw indentRes.error
    if (ledgerRes.error) throw ledgerRes.error

    for (const q of queueRes.data || []) queueById.set(q.id, q)
    for (const i of indentRes.data || []) links.get(i.check_inventory_id)?.indents.push(i)
    for (const l of ledgerRes.data || []) links.get(l.check_inventory_id)?.ledgers.push(l)
  }))
  for (const q of queueById.values()) {
    for (const id of new Set([q.source_id, ...(q.merged_source_ids || [])])) links.get(id)?.queues.push(q)
  }
  return links
}

// A queue row emptied by an edit is kept as 'cancelled' with no items (its
// released-stock rows would cascade-delete with it) — it's a placeholder,
// not a downstream commitment, so it doesn't lock the wave.
const isEmptiedQueue = (q: any) => q.status === "cancelled" && (q.items || []).length === 0

function isWaveEditable(link: { queues: any[]; indents: any[]; ledgers: any[] }) {
  return (
    link.queues.every((q) => q.status === "pending" || isEmptiedQueue(q)) &&
    link.indents.every((i) => !i.indent_created_at && !i.material_received) &&
    link.ledgers.every((l) => l.status === "pending")
  )
}

function preInvoiceStatusOf(link: { queues: any[] }) {
  const queues = link.queues.filter((q) => !isEmptiedQueue(q))
  if (queues.length === 0) return "none"
  return queues.some((q) => q.status === "pending") ? "pending" : "processed"
}

// Stage 2 — Packing List (Check Inventory).
//
// Can now be scanned more than once per order (otp_check_inventory's old
// UNIQUE(order_id) was dropped — see Database/52_indent_creation_stage.sql).
// Pending is a union of THREE kinds of rows, tagged `scanType` so the
// frontend knows what to compare scans against and where shortage should
// go on submit:
//
//   "new"     — order never scanned before (no otp_check_inventory row at
//               all yet). Compare against the full order item list. Any
//               shortage found creates this order's first (not
//               necessarily only, see "updated" below) otp_indent_creation
//               row.
//   "repeat"  — order already has an otp_check_inventory_shortage ledger
//               row still status='pending' (put there once an Indent
//               Creation's Material Received flips to Yes/No — see
//               indent-creation/route.ts). Compare against those
//               outstanding ledger rows PLUS any live quotation-drift delta
//               on top (see computeReconciliation) — a quotation edit can
//               land while this order is mid-repeat-cycle, and it must not
//               get stuck behind it until the cycle finishes. Delta items
//               already present in the ledger have their qty bumped up by
//               the delta amount; brand-new items (not in the ledger) are
//               appended with no shortageLedgerId, so they flow through
//               submit as fresh items (see POST). Any shortage found this
//               time for an existing ledger item stays in this same ledger
//               (successor rows) — it never goes back to Indent Creation.
//   "updated" — order was scanned before and has no outstanding "repeat"
//               ledger right now, but its LIVE order.items no longer
//               matches what was last accounted for — see
//               computeReconciliation's own comment below for why this
//               can happen (a quotation edited in Lead-To-Order after
//               order conversion). Compare against just the delta
//               (new/increased items), not the whole order again.
//
// History: a matching otp_check_inventory row exists (FK: order_id ->
//          otp_orders.id) — every scan attempt, new/repeat/updated. Each
//          history row also carries `overResolvedItems` — item names
//          whose live quotation now wants LESS than what's already been
//          processed (can't auto-reconcile, surfaced read-only).
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const status = searchParams.get("status") // "pending" | "history"
    const supabase = getSupabaseAdmin()
    const timer = createTimer()

    if (status === "history") {
      // History is server-paged only (?page=): search / CRM / availability / only-editable /
      // access rules run in SQL on otp_v_check_inventory_history (Database/78), then the
      // per-page lookups below (acceptance, reconciliation, wave links) are keyed by this
      // page's own rows, so they stay small however large History grows.
      if (!searchParams.has("page")) {
        return NextResponse.json({ success: false, error: "History requires ?page=" }, { status: 400 })
      }
      const hp = parseHistoryParams(searchParams, ["availability", "editable"], await requestAccess(request))
      // The CRM dropdown facet (page 1 only, scans the whole view) does not depend on the page rows -> start it now.
      const facetPromise = timer.time("facet", crmFacet(supabase, "otp_v_check_inventory_history", hp))
      facetPromise.catch(() => {}) // avoid an unhandled rejection if an earlier step throws first; awaited below otherwise
      const oneWave = searchParams.get("inventoryId") // a notification's "Click to View": that wave only
      const waveQuery = applyHistoryFilters(
        supabase.from("otp_v_check_inventory_history").select("*", { count: "exact" }),
        hp,
        { extraEq: { availability: "availability_status", editable: "is_editable" } }
      )
      const { data: inventoryRows, error, count } = (await timer.time("page", (oneWave ? waveQuery.eq("id", oneWave) : waveQuery)
        .order("created_at", { ascending: false })
        .order("id")
        .range(hp.offset, hp.to))) as { data: any[] | null; error: { message: string } | null; count: number | null }

      if (error) throw error

      const orderIds = (inventoryRows || []).map((r: any) => r.order_id).filter(Boolean)
      const acceptancePromise = orderIds.length
        ? supabase.from("otp_orders_acceptable").select("*").in("order_id", orderIds)
        : Promise.resolve({ data: [] as any[], error: null })

      // One reconciliation check per unique order (not per history row —
      // the same order can have many past scan attempts) to flag any whose
      // live quotation now wants LESS of an item than Packing List has
      // already processed (can't be auto-fixed by a re-scan, since that
      // material may already be invoiced — see computeReconciliation above).
      const uniqueOrderIds = Array.from(new Set((inventoryRows || []).map((r: any) => r.order_id).filter(Boolean)))
      const orderById = new Map((inventoryRows || []).map((r: any) => [r.order_id, r.order]))
      const overResolvedByOrder = new Map<string, string[]>()
      // Independent lookups keyed by this page: run together (enrich fills item_code on order.items in place).
      const [accounted, waveLinks, acceptanceRes] = await timer.time("lookups", Promise.all([
        loadAccounted(supabase, uniqueOrderIds as string[]),
        loadWaveLinks(supabase, (inventoryRows || []).map((r: any) => r.id)),
        acceptancePromise,
        enrichOrderItemsWithCode(supabase, inventoryRows || []),
      ]))
      if (acceptanceRes.error) throw acceptanceRes.error
      // The edit form asks for serials on units added to an SRN item.
      const historySrn = await srnLookup(supabase, (inventoryRows || []).flatMap((r: any) => r.items || []))
      for (const r of inventoryRows || []) for (const it of r.items || []) it.srn_required = historySrn(it)
      const acceptanceMap = new Map((acceptanceRes.data || []).map((a: any) => [a.order_id, a]))
      for (const oid of uniqueOrderIds as string[]) {
        const diffs = diffsFor(accounted.get(oid), orderById.get(oid)?.items || [])
        const overResolved = diffs.filter((d) => d.delta < 0).map((d) => d.name)
        if (overResolved.length > 0) overResolvedByOrder.set(oid, overResolved)
      }

      const shaped = (inventoryRows || []).map((r: any) => {
        // The view's flat filter columns are not part of the inventory row the page expects.
        const { order, search_text: _s, crm_name: _c, order_location: _l, is_editable: _e, ...inventory } = r
        const link = waveLinks.get(r.id)!
        return {
          order,
          acceptance: acceptanceMap.get(r.order_id) || null,
          inventory,
          overResolvedItems: overResolvedByOrder.get(r.order_id) || [],
          editable: isWaveEditable(link),
          // The CRM's pending request for this wave (Pre-Invoice "Request Edit"); History edits need one.
          editRequest: link.queues.find((q: any) => q.edit_request)?.edit_request || null,
          preInvoiceStatus: preInvoiceStatusOf(link),
        }
      })

      return pageJson(shaped, count, hp, await facetPromise, timer.headers())
    }

    // Pending — everything below is a handful of requests, run in parallel (Database/90):
    //   * released-stock hints (one query),
    //   * the "new" bucket from a pending view (no full-table downloads),
    //   * the outstanding shortage ledger rows,
    //   * the quotation-drift reconciliation of EVERY scanned order, done in SQL
    //     (otp_packing_list_drift) — only the few orders whose live items differ come back,
    //   * the caller's access.
    const [releasedStockByName, newRows, ledgerRows, driftRes, access, renameRes] = await Promise.all([
      timer.time("released", fetchOpenReleasedStockByName(supabase)),
      timer.time("new_view", fetchAll(() =>
        supabase.from("otp_v_check_inventory_new_pending").select("*").order("created_at", { ascending: false }).order("id")
      )),
      // --- "repeat" rows: orders with an outstanding otp_check_inventory_shortage
      // ledger (created once Indent Creation's Material Received is answered).
      timer.time("ledger", fetchAll(() =>
        supabase
          .from("otp_check_inventory_shortage")
          .select("*, order:otp_orders(*)")
          .eq("status", "pending")
          .order("created_at", { ascending: false })
          .order("id")
      )),
      timer.time("drift_rpc", supabase.rpc("otp_packing_list_drift")),
      timer.time("access", requestAccess(request)),
      // Whole (small) rename table: feeds both the item_code lookup and nameAliases below.
      timer.time("renames", supabase.from("lto_item_renames").select("item_code, old_name, new_name")),
    ])
    if (driftRes.error) throw driftRes.error
    const driftByOrder = new Map<string, { name: string; delta: number }[]>(
      ((driftRes.data || []) as { order_id: string; diffs: { name: string; delta: number }[] }[]).map((r) => [
        r.order_id,
        (r.diffs || []).map((d) => ({ name: d.name, delta: Number(d.delta) })),
      ])
    )

    // --- "new" rows: orders whose stage-2 planned date is set but that
    // have NEVER had an otp_check_inventory row.
    const newShaped = newRows.map((r: any) => {
      const { order, ...acceptance } = r
      if (order?.items) {
        order.items = order.items.map((it: any) => ({
          ...it,
          releasedStockAvailable: releasedStockByName.get(nameKey(it.item_name)) || [],
        }))
      }
      return { order, acceptance, inventory: null, scanType: "new", shortageItems: [] }
    })

    const repeatOrderIds: string[] = Array.from(new Set(ledgerRows.map((r: any) => r.order_id)))
    const ledgerByOrder = new Map<string, any[]>()
    for (const r of ledgerRows) {
      if (!ledgerByOrder.has(r.order_id)) ledgerByOrder.set(r.order_id, [])
      ledgerByOrder.get(r.order_id)!.push(r)
    }

    // "updated" candidates: scanned orders mid-no-repeat-cycle whose live items now want MORE than was
    // accounted for. The drift query already narrowed this to a few orders, so only those are loaded.
    const repeatSet = new Set(repeatOrderIds)
    const updatedOrderIds = Array.from(driftByOrder.entries())
      .filter(([oid, diffs]) => !repeatSet.has(oid) && diffs.some((d) => d.delta > 0))
      .map(([oid]) => oid)

    const [repeatAcceptanceRows, updatedOrders, updatedAcceptanceRows] = await timer.time("followups", Promise.all([
      fetchByIds(repeatOrderIds, (chunk) => supabase.from("otp_orders_acceptable").select("*").in("order_id", chunk)),
      fetchByIds(updatedOrderIds, (chunk) => supabase.from("otp_orders").select("*").in("id", chunk)),
      fetchByIds(updatedOrderIds, (chunk) => supabase.from("otp_orders_acceptable").select("*").in("order_id", chunk)),
    ]))
    const acceptanceByOrder = new Map(repeatAcceptanceRows.map((a: any) => [a.order_id, a]))

    const repeatShaped = repeatOrderIds.map((orderId) => {
      const rows = ledgerByOrder.get(orderId)!
      const order = rows[0].order

      const shortageItems = rows.map((r: any) => ({
        shortageLedgerId: r.id as string | null,
        item_code: r.item_code,
        item_name: r.item_name,
        shortage_qty: Number(r.shortage_qty) || 0,
        releasedStockAvailable: releasedStockByName.get(nameKey(r.item_name)) || [],
      }))

      // Merge in any live quotation-drift on top of the ledger's own
      // frozen items — the accounted side already includes this order's own
      // pending ledger rows, so delta here is purely what's missing beyond
      // them, safe to add without double-counting.
      for (const inc of (driftByOrder.get(orderId) || []).filter((d) => d.delta > 0)) {
        const key = nameKey(inc.name)
        const existing = shortageItems.find((si) => nameKey(si.item_name) === key)
        if (existing) {
          existing.shortage_qty += inc.delta
        } else {
          shortageItems.push({
            shortageLedgerId: null,
            item_code: null, // backfilled below once enrichOrderItemsWithCode resolves order.items codes
            item_name: inc.name,
            shortage_qty: inc.delta,
            releasedStockAvailable: releasedStockByName.get(nameKey(inc.name)) || [],
          })
        }
      }

      return {
        order,
        acceptance: acceptanceByOrder.get(orderId) || null,
        inventory: null,
        scanType: "repeat",
        dueSince: rows[rows.length - 1].created_at, // rows are newest first
        shortageItems,
      }
    })

    // --- "updated" rows: orders that have been scanned before (not "new")
    // and have no outstanding repeat-ledger right now, but whose LIVE
    // order.items no longer matches what Packing List last accounted for —
    // see computeReconciliation's comment. Orders still mid-repeat-cycle are
    // excluded because their drift is already merged into "repeat" above —
    // never double-surfaced in both buckets.
    const updatedAcceptanceMap = new Map(updatedAcceptanceRows.map((a: any) => [a.order_id, a]))
    const updatedShaped: any[] = updatedOrders.map((order: any) => ({
      order,
      acceptance: updatedAcceptanceMap.get(order.id) || null,
      inventory: null,
      scanType: "updated",
      // Every item whose quotation qty moved since the last wave (+ added / - reduced); the Process form lists only these.
      changes: (driftByOrder.get(order.id) || []).map((d) => ({ name: d.name, delta: d.delta })),
      shortageItems: (driftByOrder.get(order.id) || [])
        .filter((d) => d.delta > 0)
        .map((d) => ({
          item_code: null, // backfilled below once enrichOrderItemsWithCode resolves order.items codes
          item_name: d.name,
          shortage_qty: d.delta, // "qty to check" — not an existing outstanding shortage
          releasedStockAvailable: releasedStockByName.get(nameKey(d.name)) || [],
        })),
    }))

    const shaped: any[] = [...newShaped, ...repeatShaped, ...updatedShaped]
    // Already-packed qty per item across every earlier wave of the order (Process form reference).
    // "new" orders have no wave yet, so only partial / updated orders are looked up.
    // Independent of the item-code lookup -> run together.
    const packedOrderIds = Array.from(new Set([...repeatShaped, ...updatedShaped].map((r: any) => r.order?.id).filter(Boolean)))
    const [, packedByOrder] = await timer.time("enrich_packed", Promise.all([
      enrichOrderItemsWithCode(supabase, shaped, renameRes.data || []),
      fetchPackedByOrder(supabase, packedOrderIds as string[]),
    ]))
    for (const row of shaped) {
      row.packedByName = packedByOrder.get(row.order?.id) || {}
      // Indent received but nothing of the order ever scanned (the first wave was "Not Available"): it is a first scan, so it sits in New, not Partial.
      row.awaitingFirstScan = row.scanType === "repeat" && Object.values(row.packedByName).every((q) => !q)
    }

    // Backfill item codes for any shortageItems entry still missing one
    // (new "updated" rows, and drift-merged entries appended to "repeat"
    // rows above) now that order.items[].item_code has been resolved.
    for (const row of [...repeatShaped, ...updatedShaped]) {
      const codeByName = new Map((row.order.items || []).map((it: any) => [nameKey(it.item_name), it.item_code]))
      for (const si of row.shortageItems) {
        if (!si.item_code) si.item_code = codeByName.get(nameKey(si.item_name)) || null
      }
    }

    // Which items need a serial per unit (Process form shows the serial boxes and blocks submit without them).
    const needsSrn = await srnLookup(supabase, shaped.flatMap((r: any) => [...(r.order?.items || []), ...(r.shortageItems || [])]))
    for (const r of shaped) for (const it of [...(r.order?.items || []), ...(r.shortageItems || [])]) it.srn_required = needsSrn(it)

    // Items renamed in lto_items (Tally names): old and new name are the same item. The page uses
    // this to match a scanned QR / order item whichever name either side carries.
    const nameAliases: Record<string, string> = {}
    for (const r of renameRes.data || []) nameAliases[nameKey(r.old_name)] = nameKey(r.new_name)

    return NextResponse.json({ success: true, data: scopeRowsByAccess(shaped, access), nameAliases }, { headers: timer.headers() })
  } catch (err: any) {
    console.error("GET /api/otp-supabase/packing-list exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

interface ScanItemPayload {
  item_code: string
  item_name: string
  ordered_qty: number
  scanned_qty: number
  serials?: string[]
  shortageLedgerId?: string // present only for scanType "repeat" items
  // How much of this item's shortage is being covered by a Stock Transfer
  // from another godown instead of an Indent (fresh shortage only) — see
  // routeFreshShortage's transferItems.
  transfer_qty?: number
}

interface AccessoryPayload {
  item_name: string
  quantity: number
}

export async function POST(request: Request) {
  try {
    const { actorName } = await requestAccess(request)
    const body = await request.json()
    const { orderId, items, accessories, subGodown } = body as {
      orderId: string
      items: ScanItemPayload[]
      accessories?: AccessoryPayload[]
      subGodown?: string | null
    }

    if (!orderId || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { success: false, error: "Missing orderId or items" },
        { status: 400 }
      )
    }

    const supabase = getSupabaseAdmin()

    // The page shows one line per item and sends its newest ledger row; the older pending rows of that item are the
    // same line (lib/otp-utils.ts mapCheckInventoryRowToUI). A row that came in after the form opened stays pending.
    const ledgerIds: string[] = []
    const tracked = items.filter((it) => it.shortageLedgerId)
    if (tracked.length > 0) {
      const { data: open, error: openError } = await supabase
        .from("otp_check_inventory_shortage")
        .select("id, item_name, created_at")
        .eq("order_id", orderId)
        .eq("status", "pending")
      if (openError) throw openError
      for (const it of tracked) {
        const own = open.find((l) => l.id === it.shortageLedgerId)
        if (!own) return NextResponse.json({ success: false, error: `${it.item_name}: already packed from another screen. Refresh the page.` }, { status: 409 })
        ledgerIds.push(...open.filter((l) => nameKey(l.item_name) === nameKey(own.item_name) && l.created_at <= own.created_at).map((l) => l.id))
      }
    }

    // A fresh scan (no ledger-tracked item) must not open a second indent while an earlier one is still waiting for Material Received.
    if (!items.some((it) => it.shortageLedgerId)) {
      const [{ count: openIndents }, { count: openLedger }] = await Promise.all([
        supabase.from("otp_indent_creation").select("id", { count: "exact", head: true }).eq("order_id", orderId).is("material_received", null),
        supabase.from("otp_check_inventory_shortage").select("id", { count: "exact", head: true }).eq("order_id", orderId).eq("status", "pending"),
      ])
      if (openIndents || openLedger) {
        return NextResponse.json({ success: false, error: "This order already has an indent / shortage pending — scan it after the material is received" }, { status: 409 })
      }
    }

    // `serials` (the individually-numbered QR labels scanned for this item,
    // if any — see packing-list/page.tsx) rides along into
    // otp_check_inventory.items purely for traceability; it isn't used by
    // shortage/pre-invoice-queue logic below, which only ever needs qty.
    const normalized = items.map((it) => {
      const ordered = Number(it.ordered_qty) || 0
      const scanned = Number(it.scanned_qty) || 0
      const shortage = Math.max(ordered - scanned, 0)
      return {
        item_code: it.item_code,
        item_name: it.item_name,
        ordered_qty: ordered,
        scanned_qty: scanned,
        shortage_qty: shortage,
        serials: it.serials || [],
        shortageLedgerId: it.shortageLedgerId || null,
        transfer_qty: Math.max(0, Math.floor(Number(it.transfer_qty) || 0)),
      }
    })

    // SRN items: exactly one distinct serial per packed unit, and none already packed on another order.
    const needsSrn = await srnLookup(supabase, normalized)
    const problems: string[] = []
    const claims: { item_key: string; serial_key: string; serial_no: string }[] = []
    for (const it of normalized) {
      it.serials = cleanSerials(it.serials)
      if (hasDupes(it.serials)) problems.push(`${it.item_name}: the same serial is entered twice`)
      if (!needsSrn(it)) continue // other items keep their serials for traceability only (a bulk label may repeat)
      if (it.scanned_qty > 0 && it.serials.length !== it.scanned_qty) {
        problems.push(`${it.item_name}: ${it.scanned_qty} serial(s) required, ${it.serials.length} given`)
      }
      for (const sn of it.serials) claims.push({ item_key: serialItemKey(it), serial_key: sn.toUpperCase(), serial_no: sn })
    }
    problems.push(...(await serialConflicts(supabase, claims)))
    if (problems.length > 0) return NextResponse.json({ success: false, error: problems.join("; ") }, { status: 400 })

    const totalShortage = normalized.reduce((sum, it) => sum + it.shortage_qty, 0)
    const totalScanned = normalized.reduce((sum, it) => sum + it.scanned_qty, 0)
    const availabilityStatus = totalShortage === 0 ? "Available" : totalScanned === 0 ? "Not Available" : "Partial"

    // Consume any open cross-order released-stock (see
    // Database/55_otp_released_stock.sql / the GET branch's
    // releasedStockAvailable hint) for whatever this scan reports finding —
    // FIFO by created_at, capped at qty_remaining, floor at 0. Best-effort
    // and independent of the rest of this submit: a release-pool hiccup
    // here must never block a normal scan from going through.
    try {
      await consumeReleased(supabase, orderId, normalized.map((it) => ({ item_name: it.item_name, qty: it.scanned_qty })))
    } catch (releaseConsumeErr) {
      console.warn("Released-stock consumption failed (non-blocking):", releaseConsumeErr)
    }

    const { data: order, error: orderError } = await supabase
      .from("otp_orders")
      .select("order_no, quotation_number, order_location")
      .eq("id", orderId)
      .maybeSingle()
    if (orderError) throw orderError
    if (!order) {
      return NextResponse.json({ success: false, error: "Order not found" }, { status: 404 })
    }

    // Accessories scanned at this stage aren't part of the order's own item
    // list -- written straight onto otp_orders (not otp_check_inventory) so
    // every later stage's Pending/History view can read it via the same
    // `order` join they already have, same as items/total_qty/crm_name etc.
    if (Array.isArray(accessories)) {
      const normalizedAccessories = accessories
        .filter((a) => a?.item_name)
        .map((a) => ({ item_name: a.item_name, quantity: Number(a.quantity) || 0 }))
      const { error: accessoriesError } = await supabase
        .from("otp_orders")
        .update({ items_accessories: normalizedAccessories })
        .eq("id", orderId)
      if (accessoriesError) throw accessoriesError
    }

    // 1. otp_check_inventory — always a fresh row now (one per scan attempt,
    // new or repeat), no more upsert-by-order_id.
    const { data: inventoryRow, error: inventoryError } = await supabase
      .from("otp_check_inventory")
      .insert({
        order_id: orderId,
        availability_status: availabilityStatus,
        items: normalized,
        created_by: actorName,
        actual_date: new Date().toISOString(),
      })
      .select()
      .single()
    if (inventoryError) throw inventoryError

    if (claims.length > 0) {
      const { error: claimError } = await supabase
        .from("otp_item_serials")
        .insert(claims.map((c) => ({ ...c, order_id: orderId, check_inventory_id: inventoryRow.id })))
      if (claimError) {
        // shortcut: a parallel submit claimed the same serial after the pre-check above; undo this row only (released-stock use above is not rolled back).
        await supabase.from("otp_check_inventory").delete().eq("id", inventoryRow.id)
        if (claimError.code === "23505") return NextResponse.json({ success: false, error: "A serial was just packed on another order — recheck the serials" }, { status: 409 })
        throw claimError
      }
    }

    // 2. Shortage handling — split by whether each ITEM carries a
    // shortageLedgerId, not by whether this order has an otp_indent_creation
    // row. A "repeat" scan's items always carry one (even for orders whose
    // ledger predates Indent Creation entirely — e.g. the 4 rows carried
    // forward from the old otp_material_shortage table, see
    // Database/52_indent_creation_stage.sql), and those must always resolve
    // through the ledger, never through Indent Creation.
    const ledgerTrackedItems = normalized.filter((it) => it.shortageLedgerId)
    const freshShortageItems = normalized.filter((it) => !it.shortageLedgerId && it.shortage_qty > 0)

    if (ledgerTrackedItems.length > 0) {
      // Every ledger row this scan addressed is done with, whatever the
      // outcome — fully found (no successor) or still short (successor row
      // below carries the remainder forward).
      const { error: resolveError } = await supabase
        .from("otp_check_inventory_shortage")
        .update({ status: "resolved" })
        .in("id", ledgerIds)
      if (resolveError) throw resolveError

      const successorRows = ledgerTrackedItems
        .filter((it) => it.shortage_qty > 0)
        .map((it) => ({
          order_id: orderId,
          check_inventory_id: inventoryRow.id,
          item_code: it.item_code,
          item_name: it.item_name,
          shortage_qty: it.shortage_qty,
          parent_id: it.shortageLedgerId,
        }))
      if (successorRows.length > 0) {
        const { error: successorError } = await supabase.from("otp_check_inventory_shortage").insert(successorRows)
        if (successorError) throw successorError
      }
    }

    // Per-ITEM eligibility, not per-order — see routeFreshShortage. The part of
    // a shortage the packer is covering with a Stock Transfer stays in Packing
    // List (ledger); only the rest becomes an Indent.
    const toIndent: typeof freshShortageItems = []
    const toTransfer: typeof freshShortageItems = []
    for (const it of freshShortageItems) {
      const transferQty = Math.min(it.transfer_qty, it.shortage_qty)
      if (transferQty > 0) toTransfer.push({ ...it, shortage_qty: transferQty })
      if (it.shortage_qty - transferQty > 0) toIndent.push({ ...it, shortage_qty: it.shortage_qty - transferQty })
    }
    await routeFreshShortage(supabase, orderId, inventoryRow.id, toIndent, toTransfer)

    // 3. Available portion -> otp_pre_invoice_queue (one wave for this submission)
    // `serials` rides along so Pre-Invoice can prefill one row per
    // physical unit instead of just a lump qty — see pre-invoice/page.tsx.
    const availableItems = normalized
      .filter((it) => it.scanned_qty > 0)
      .map((it) => ({ item_code: it.item_code, item_name: it.item_name, qty: it.scanned_qty, serials: it.serials }))

    if (availableItems.length > 0) {
      const { data: newQueue, error: queueError } = await supabase
        .from("otp_pre_invoice_queue")
        .insert({
          order_id: orderId,
          quotation_number: order.quotation_number || null,
          source_stage: "packing_list",
          source_id: inventoryRow.id,
          items: availableItems,
          // Derived from the order's own location whenever it has one (the
          // client's pick is only used for pre-Database/63 orders with none).
          sub_godown: order.order_location ? subGodownFor(order.order_location) : subGodown || null,
        })
        .select("id")
        .single()
      if (queueError) throw queueError
      // Hold this wave's stock at the order's location in IMS until Pre-Invoice.
      await syncWaveReservation(supabase, newQueue.id)
    }

    return NextResponse.json({ success: true, availabilityStatus })
  } catch (err: any) {
    console.error("POST /api/otp-supabase/packing-list exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

// Hold / unhold and priority of an ORDER (open to every logged-in role). hold_by / hold_at always
// hold whoever last held or unheld it. An urgent order cannot be held, and a held one cannot be made urgent.
export async function PUT(request: Request) {
  try {
    const { actorName } = await requestAccess(request)
    if (!actorName) return NextResponse.json({ success: false, error: "Not signed in" }, { status: 401 })
    const { orderId, action, priority } = (await request.json()) as { orderId?: string; action?: string; priority?: string }
    if (!orderId || !["hold", "unhold", "priority"].includes(action || "")) {
      return NextResponse.json({ success: false, error: "Missing orderId or invalid action" }, { status: 400 })
    }
    if (action === "priority" && priority !== "urgent" && priority !== "regular") {
      return NextResponse.json({ success: false, error: "Priority must be urgent or regular" }, { status: 400 })
    }

    if (action === "priority" && priority === "urgent" && !urgentAllowedNow()) {
      return NextResponse.json({ success: false, error: URGENT_WINDOW_MSG }, { status: 403 })
    }

    const supabase = getSupabaseAdmin()
    const { data: order, error: readError } = await supabase.from("otp_orders").select("is_hold, priority").eq("id", orderId).maybeSingle()
    if (readError) throw readError
    if (!order) return NextResponse.json({ success: false, error: "Order not found" }, { status: 404 })

    let patch: Record<string, unknown>
    if (action === "priority") {
      if (priority === "urgent" && order.is_hold) {
        return NextResponse.json({ success: false, error: "Unhold the order before making it Urgent" }, { status: 409 })
      }
      patch = { priority }
    } else {
      if (action === "hold" && order.priority === "urgent") {
        return NextResponse.json({ success: false, error: "An Urgent order cannot be put on hold. Set it to Regular first" }, { status: 409 })
      }
      patch = { is_hold: action === "hold", hold_by: actorName, hold_at: new Date().toISOString() }
    }

    const { data, error } = await supabase.from("otp_orders").update(patch).eq("id", orderId).select("is_hold, priority, hold_by, hold_at").single()
    if (error) throw error
    return NextResponse.json({ success: true, data })
  } catch (err: any) {
    console.error("PUT /api/otp-supabase/packing-list exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

// Packing List History edit — applies a CRM edit request (Pre-Invoice "Request Edit", stored on the wave's queue row
// as edit_request); without one the wave is read-only. Only the requested items change, scanned qty anywhere in
// 0..ordered:
//   - cut: the freed units go to released stock (with their serials) and ordered drops with them, so the shortage /
//     Indent stays as it was;
//   - raise: the shortage shrinks (its Indent / ledger follows) and the units are taken from released stock.
// The change is cascaded into this wave's Pre-Invoice queue row, which is unlocked afterwards.
//
// ponytail: sequential writes, not one DB transaction (same as POST above) — a failure part-way can leave a wave
// half-edited. Move the cascade into a plpgsql function if that ever happens in practice.
export async function PATCH(request: Request) {
  try {
    const { actorName } = await requestAccess(request)
    const { inventoryId, items, removedSerials, addedSerials } = (await request.json()) as {
      inventoryId: string
      items: { item_name: string; scanned_qty: number }[]
      removedSerials?: Record<string, string[]> // item_name -> serials taken out of a cut item
      addedSerials?: Record<string, string[]> // item_name -> serials of the units a raise adds (required for SRN items)
    }
    if (!inventoryId || !Array.isArray(items)) {
      return NextResponse.json({ success: false, error: "Missing inventoryId or items" }, { status: 400 })
    }

    const supabase = getSupabaseAdmin()

    const { data: inv, error: invError } = await supabase
      .from("otp_check_inventory")
      .select("id, order_id, items, order:otp_orders(order_no, crm_name)")
      .eq("id", inventoryId)
      .maybeSingle()
    if (invError) throw invError
    if (!inv) return NextResponse.json({ success: false, error: "History row not found" }, { status: 404 })

    const link = (await loadWaveLinks(supabase, [inventoryId])).get(inventoryId)!
    if (!isWaveEditable(link)) {
      return NextResponse.json(
        { success: false, error: "This wave has already moved forward in Pre-Invoice / Indent Creation and can no longer be edited" },
        { status: 409 }
      )
    }
    const queue = link.queues.find((q) => q.edit_request)
    if (!queue) {
      return NextResponse.json({ success: false, error: "CRM has not requested an edit for this Packing List" }, { status: 409 })
    }

    const order = inv.order as any
    const reasonByName = new Map<string, string>((queue.edit_request.items || []).map((r: any) => [nameKey(r.item_name), r.reason]))
    const scannedByName = new Map(items.map((it) => [nameKey(it.item_name), Number(it.scanned_qty)]))

    // Units an earlier cut on this order freed (still unclaimed) can be taken back: ordered grows by the overflow.
    const { data: freed, error: freedError } = await supabase
      .from("otp_released_stock").select("item_name, qty_remaining").eq("from_edit_request", true).eq("source_order_id", inv.order_id).gt("qty_remaining", 0)
    if (freedError) throw freedError
    const ownFree = new Map<string, number>()
    for (const f of freed || []) ownFree.set(nameKey(f.item_name), (ownFree.get(nameKey(f.item_name)) || 0) + Number(f.qty_remaining))

    const headroom = await orderHeadroom(supabase, inv.order_id)
    const needsSrn = await srnLookup(supabase, (inv.items || []) as any[])
    // Pass 1 (no writes): validate and plan every item.
    const plan = []
    for (const it of (inv.items || []) as any[]) {
      const key = nameKey(it.item_name)
      const oldOrdered = Number(it.ordered_qty) || 0
      const oldScanned = Number(it.scanned_qty) || 0
      const oldShortage = Number(it.shortage_qty) || 0
      const newScanned = reasonByName.has(key) && scannedByName.has(key) ? scannedByName.get(key)! : oldScanned
      // Also never past the order's total qty across all waves (otp_orders.items).
      const maxScanned = Math.min(oldOrdered + (ownFree.get(key) || 0), oldScanned + (headroom[key] ?? 0))
      if (!Number.isInteger(newScanned) || newScanned < 0 || newScanned > maxScanned) {
        return NextResponse.json(
          { success: false, error: `${it.item_name}: scanned qty must be a whole number between 0 and ${maxScanned}` },
          { status: 400 }
        )
      }
      const dScan = newScanned - oldScanned
      let serials: string[] = it.serials || []
      const removed = new Set<string>()
      if (dScan < 0 && serials.length > 0) {
        // Units without a serial go first; every other cut unit must name its serial.
        const need = Math.max(0, -dScan - Math.max(0, oldScanned - serials.length))
        const picked = Array.from(new Set(removedSerials?.[it.item_name] || []))
        if (picked.length !== need || picked.some((sn) => !serials.includes(sn))) {
          return NextResponse.json({ success: false, error: `${it.item_name}: scan or enter exactly ${need} serial(s) of the units being removed` }, { status: 400 })
        }
        picked.forEach((sn) => removed.add(sn))
        serials = serials.filter((sn) => !removed.has(sn))
      }
      const added = dScan > 0 ? cleanSerials(addedSerials?.[it.item_name]) : []
      if (dScan > 0 && (added.length > dScan || (needsSrn(it) && added.length !== dScan) || hasDupes([...serials, ...added]))) {
        return NextResponse.json({ success: false, error: `${it.item_name}: enter ${dScan} distinct new serial(s) for the units being added` }, { status: 400 })
      }
      serials = [...serials, ...added]
      plan.push({
        it, key, dScan, removed, added, serials, oldScanned, oldOrdered, oldShortage, newScanned,
        newOrdered: dScan < 0 ? oldOrdered + dScan : Math.max(oldOrdered, newScanned),
        newShortage: dScan < 0 ? oldShortage : oldShortage - (dScan - Math.max(0, newScanned - oldOrdered)),
      })
    }
    const claims = plan.filter((p) => p.added.length > 0 && needsSrn(p.it)).flatMap((p) =>
      p.added.map((sn) => ({ item_key: serialItemKey(p.it), serial_key: sn.toUpperCase(), serial_no: sn }))
    )
    const taken = await serialConflicts(supabase, claims)
    if (taken.length > 0) return NextResponse.json({ success: false, error: taken.join("; ") }, { status: 400 })
    // Not strict: a raise beyond the free pool is a packer's correction of a wrong scan (units were physically there), so it goes through.
    await consumeReleased(supabase, inv.order_id, plan.filter((p) => p.dScan > 0).map((p) => ({ item_name: p.it.item_name, qty: p.dScan })))

    // Pass 2: write.
    const queueItems: any[] = [...(queue.items || [])]
    const dirtyIndents = new Set<any>()
    const releaseRows: any[] = []
    const changes: any[] = []
    const newInvItems: any[] = []

    for (const p of plan) {
      const { it, key, dScan, removed, newScanned, newOrdered, newShortage, oldScanned, oldOrdered, oldShortage } = p
      newInvItems.push({ ...it, ordered_qty: newOrdered, scanned_qty: newScanned, shortage_qty: newShortage, serials: p.serials })
      if (dScan === 0) continue
      changes.push({
        item_name: it.item_name,
        ordered_before: oldOrdered,
        ordered_after: newOrdered,
        scanned_before: oldScanned,
        scanned_after: newScanned,
        shortage_before: oldShortage,
        shortage_after: newShortage,
        reason: reasonByName.get(key),
      })

      // Packed portion -> this wave's Pre-Invoice queue row
      const idx = queueItems.findIndex((q) => nameKey(q.item_name) === key)
      const qty = (idx >= 0 ? Number(queueItems[idx].qty) || 0 : 0) + dScan
      if (idx >= 0) {
        if (qty <= 0) queueItems.splice(idx, 1)
        else queueItems[idx] = { ...queueItems[idx], qty, serials: [...(queueItems[idx].serials || []).filter((sn: string) => !removed.has(sn)), ...p.added].slice(0, qty) }
      } else if (dScan > 0) {
        queueItems.push({ item_code: it.item_code, item_name: it.item_name, qty: dScan, serials: p.added })
      }

      if (dScan < 0) {
        releaseRows.push({
          item_name: it.item_name,
          item_code: it.item_code || null,
          qty_released: -dScan,
          qty_remaining: -dScan,
          source_order_id: inv.order_id,
          source_queue_id: queue.id,
          reason: reasonByName.get(key) || "CRM edit request",
          released_by: actorName,
          from_edit_request: true,
          serials: Array.from(removed),
        })
        continue
      }

      // Raised: the shortage that was waiting shrinks wherever this wave routed it
      if (it.shortageLedgerId) {
        const successor = link.ledgers.find((l) => l.parent_id === it.shortageLedgerId)
        if (successor) {
          const { error } =
            newShortage > 0
              ? await supabase.from("otp_check_inventory_shortage").update({ shortage_qty: newShortage }).eq("id", successor.id)
              : await supabase.from("otp_check_inventory_shortage").delete().eq("id", successor.id)
          if (error) throw error
        }
        continue
      }

      const indentRow = link.indents.find((r) => (r.items || []).some((x: any) => nameKey(x.item_name) === key))
      const freshLedger = link.ledgers.find((l) => !l.parent_id && nameKey(l.item_name) === key)
      if (indentRow && freshLedger) {
        // Split shortage: part waits on a Stock Transfer (ledger), the rest is on the Indent. The ledger part is
        // the packer's own commitment and stays unless the whole shortage drops below it.
        const ledgerQty = Number(freshLedger.shortage_qty) || 0
        indentRow.items = indentRow.items.map((x: any) =>
          nameKey(x.item_name) === key ? { ...x, qty: Math.max(0, newShortage - ledgerQty) } : x
        )
        dirtyIndents.add(indentRow)
        if (newShortage < ledgerQty) {
          const { error } =
            newShortage > 0
              ? await supabase.from("otp_check_inventory_shortage").update({ shortage_qty: newShortage }).eq("id", freshLedger.id)
              : await supabase.from("otp_check_inventory_shortage").delete().eq("id", freshLedger.id)
          if (error) throw error
        }
      } else if (indentRow) {
        indentRow.items = indentRow.items.map((x: any) => (nameKey(x.item_name) === key ? { ...x, qty: newShortage } : x))
        dirtyIndents.add(indentRow)
      } else if (freshLedger) {
        const { error } =
          newShortage > 0
            ? await supabase.from("otp_check_inventory_shortage").update({ shortage_qty: newShortage }).eq("id", freshLedger.id)
            : await supabase.from("otp_check_inventory_shortage").delete().eq("id", freshLedger.id)
        if (error) throw error
      }
    }

    // Serial registry follows the edit: cut units free their serials, added units claim theirs.
    for (const p of plan.filter((x) => x.removed.size > 0)) {
      const { error } = await supabase.from("otp_item_serials").delete().eq("item_key", serialItemKey(p.it)).in("serial_key", Array.from(p.removed).map((s) => s.toUpperCase()))
      if (error) throw error
    }
    if (claims.length > 0) {
      const { error } = await supabase.from("otp_item_serials").insert(claims.map((c) => ({ ...c, order_id: inv.order_id, check_inventory_id: inventoryId })))
      if (error) throw error
    }

    for (const row of dirtyIndents) {
      // Nothing left to indent (shortage fully covered) and not created yet: drop it instead of leaving a 0-qty row.
      const empty = row.items.every((x: any) => !(Number(x.qty) > 0)) && !row.indent_created_at
      const { error } = empty
        ? await supabase.from("otp_indent_creation").delete().eq("id", row.id)
        : await supabase.from("otp_indent_creation").update({ items: row.items }).eq("id", row.id)
      if (error) throw error
    }
    if (releaseRows.length > 0) {
      const { error } = await supabase.from("otp_released_stock").insert(releaseRows)
      if (error) throw error
    }

    // Never delete the queue row (released stock points at it): emptied -> cancelled placeholder. Either way the
    // request is done, so the wave unlocks.
    const { error: queueError } = await supabase
      .from("otp_pre_invoice_queue")
      .update(queueItems.length === 0 ? { items: [], status: "cancelled", edit_request: null } : { items: queueItems, edit_request: null })
      .eq("id", queue.id)
      .eq("status", "pending")
    if (queueError) throw queueError
    // The edit changed what this wave holds — keep IMS's reservation in step.
    await syncWaveReservation(supabase, queue.id)

    const totalShortage = newInvItems.reduce((s, it) => s + it.shortage_qty, 0)
    const totalScanned = newInvItems.reduce((s, it) => s + it.scanned_qty, 0)
    const { error: invUpdateError } = await supabase
      .from("otp_check_inventory")
      .update({
        items: newInvItems,
        availability_status: totalShortage === 0 ? "Available" : totalScanned === 0 ? "Not Available" : "Partial",
        updated_by: actorName,
      })
      .eq("id", inventoryId)
    if (invUpdateError) throw invUpdateError

    const { error: notifyError } = await supabase.from("otp_notifications").insert({
      stage: "packing-list",
      kind: "pl_edit",
      order_id: inv.order_id,
      inventory_id: inventoryId,
      queue_id: queue.id,
      order_no: order?.order_no || null,
      crm_name: order?.crm_name || null,
      message: `${order?.order_no || "Order"}${order?.crm_name ? ` (${order.crm_name})` : ""} — Packing List History edited by ${actorName || "someone"}`,
      changes,
      created_by: actorName,
    })
    if (notifyError) throw notifyError

    return NextResponse.json({ success: true, changes })
  } catch (err: any) {
    console.error("PATCH /api/otp-supabase/packing-list exception:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: err.status || 500 })
  }
}
