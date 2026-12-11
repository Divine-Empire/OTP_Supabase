// Single source of truth for order locations. The label is what's stored
// everywhere (otp_orders.order_location, otp_users.location, both dropdown
// tables — see Database/63_order_location.sql). Every other system's name
// for the same physical place is derived from here, never re-typed:
//   imsCode   — IMS-Supabase's ims_location_master.locationCode
//   subGodown — the existing per-wave otp_pre_invoice_queue.sub_godown value
//               (CG sub-stores only; NE has none), which IMS's sync-sales
//               already reads (Database/54_cg_sub_godown_tracking.sql).
export const ORDER_LOCATIONS = [
  { label: "Warehouse-CG", imsCode: "CG-WAREHOUSE", subGodown: "Warehouse" },
  { label: "Head-Office-CG", imsCode: "HO", subGodown: "Head Office" },
  { label: "Service-Inbound-CG", imsCode: "CG-SERVICE-INBOUND", subGodown: "Service Inbound" },
  { label: "Maniquip-CG", imsCode: "MANIQUIP", subGodown: "Maniquip" },
  { label: "Warehouse-NE", imsCode: "NE", subGodown: null },
] as const

// Admin's otp_users.location value — sees every location.
export const ALL_LOCATIONS = "all"

function find(label: string | null | undefined) {
  return ORDER_LOCATIONS.find((l) => l.label === label)
}

export function imsCodeFor(label: string | null | undefined): string | null {
  return find(label)?.imsCode ?? null
}

export function subGodownFor(label: string | null | undefined): string | null {
  return find(label)?.subGodown ?? null
}

// IMS location code -> the label users know it by. Plain "CG" is stock that
// predates the sub-godown split (it sits on the CG parent, not in any godown).
export function labelForImsCode(code: string): string {
  if (code === "CG") return "CG (unassigned)"
  return ORDER_LOCATIONS.find((l) => l.imsCode === code)?.label ?? code
}

// Indent Creation form's "Warehouse location" options (the names PFMS indents use) and which one an
// order's location maps to. Service-Inbound-CG has no matching warehouse, so it is left for the user to pick.
export const INDENT_WAREHOUSES = ["C.G Warehouse", "NE Warehouse", "Maniquip Store", "Head Office"] as const

const INDENT_WAREHOUSE_BY_LOCATION: Record<string, (typeof INDENT_WAREHOUSES)[number]> = {
  "Warehouse-CG": "C.G Warehouse",
  "Warehouse-NE": "NE Warehouse",
  "Maniquip-CG": "Maniquip Store",
  "Head-Office-CG": "Head Office",
}

export function indentWarehouseFor(orderLocation: string | null | undefined): string {
  return INDENT_WAREHOUSE_BY_LOCATION[orderLocation || ""] || ""
}
