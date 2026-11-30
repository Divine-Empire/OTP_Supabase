// Column order for the OTP stage tables: Planned and Actual sit at the front, in the place the
// Timestamp column used to start (Timestamp follows them). Pending tabs have no Actual column, so
// only the ones a list actually has are moved. Only the order changes; labels and keys are untouched.
export function plannedActualFirst<T extends { key: string }>(columns: T[]): T[] {
  const front = ["planned", "actual"].map((k) => columns.find((c) => c.key === k)).filter((c): c is T => !!c)
  const rest = columns.filter((c) => c.key !== "planned" && c.key !== "actual")
  const at = rest.findIndex((c) => c.key === "timestamp")
  if (front.length === 0 || at < 0) return columns
  return [...rest.slice(0, at), ...front, ...rest.slice(at)]
}
