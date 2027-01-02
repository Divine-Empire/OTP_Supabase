// Excel needs the BOM to read UTF-8; a leading = + - @ in a TEXT cell is neutralised so a
// name or order number can never run as a formula.
export function csvCell(value: string, isText = false): string {
  const safe = isText && /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

// lines: rows already joined from csvCell()s.
export function downloadCsv(lines: string[], fileName: string) {
  const url = URL.createObjectURL(new Blob(["\uFEFF" + lines.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" }))
  const a = document.createElement("a")
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}
