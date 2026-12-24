import type { SupabaseClient } from "@supabase/supabase-js"

// Shared by Packing List and Indent Creation so both stages show the SAME
// "Original / Packed / Remaining" numbers for an order.
//
//   Original  = otp_orders.items[].quantity
//   Packed    = sum of scanned_qty per item name over every Packing List wave
//               (otp_check_inventory.items) already recorded for the order
//   Remaining = max(Original - Packed, 0)

export const nameKey = (name?: string | null) => (name || "").trim().toLowerCase()

// Packed qty per item name (lower-cased), per order id.
export async function fetchPackedByOrder(
  supabase: SupabaseClient,
  orderIds: string[]
): Promise<Map<string, Record<string, number>>> {
  const packedByOrder = new Map<string, Record<string, number>>()
  const unique = Array.from(new Set(orderIds.filter(Boolean)))
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100)
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from("otp_check_inventory")
        .select("order_id, items")
        .in("order_id", chunk)
        .order("id")
        .range(from, from + 999)
      if (error) throw error
      for (const w of (data || []) as any[]) {
        const acc = packedByOrder.get(w.order_id) || {}
        for (const it of (w.items || []) as any[]) {
          const k = nameKey(it.item_name)
          acc[k] = (acc[k] || 0) + (Number(it.scanned_qty) || 0)
        }
        packedByOrder.set(w.order_id, acc)
      }
      if (!data || data.length < 1000) break
    }
  }
  return packedByOrder
}

// Qty still unpacked per item name for one order (otp_orders.items minus every wave's scanned qty): a wave edit may raise by at most this.
export async function orderHeadroom(supabase: SupabaseClient, orderId: string): Promise<Record<string, number>> {
  const { data, error } = await supabase.from("otp_orders").select("items").eq("id", orderId).maybeSingle()
  if (error) throw error
  const packed = (await fetchPackedByOrder(supabase, [orderId])).get(orderId) || {}
  const room: Record<string, number> = {}
  for (const it of (data?.items || []) as any[]) {
    const k = nameKey(it.item_name)
    room[k] = (room[k] || 0) + (Number(it.quantity) || 0)
  }
  for (const k in room) room[k] = Math.max(room[k] - (packed[k] || 0), 0)
  return room
}

export interface OrderItemSummary {
  item_name: string
  description: string
  ordered: number
  packed: number
  remaining: number
}

// The order's full item list with packed / remaining per item.
export function summarizeOrderItems(orderItems: any[] | null | undefined, packedByName: Record<string, number> = {}): OrderItemSummary[] {
  return (orderItems || []).map((it: any) => {
    const ordered = Number(it.quantity) || 0
    const packed = Number(packedByName[nameKey(it.item_name)]) || 0
    return { item_name: it.item_name, description: it.description || "", ordered, packed, remaining: Math.max(ordered - packed, 0) }
  })
}

export type IndentCreationFor = "Full-Order" | "Partial"

// "Indent Creation for" on the Indent Creation form. Full-Order = the indent asks for every item of
// the order at its full ordered qty (nothing packed, nothing dropped or reduced); anything else
// (item missing, qty edited down, 0 qty) = Partial. Used by the form (live) and re-checked by the API.
export function indentCreationFor(orderItems: any[] | null | undefined, indentItems: { item_name?: string; qty?: number | string }[]): IndentCreationFor {
  const ordered = new Map<string, number>()
  for (const it of orderItems || []) {
    const k = nameKey(it.item_name)
    ordered.set(k, (ordered.get(k) || 0) + (Number(it.quantity) || 0))
  }
  if (ordered.size === 0) return "Partial"
  const indented = new Map<string, number>()
  for (const it of indentItems || []) {
    const k = nameKey(it.item_name)
    indented.set(k, (indented.get(k) || 0) + (Number(it.qty) || 0))
  }
  for (const [k, qty] of ordered) {
    if ((indented.get(k) || 0) !== qty) return "Partial"
  }
  return "Full-Order"
}
