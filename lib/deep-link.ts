// A stage page opened from the global search carries ?q=<order no>&tab=<pending|history|...>.
// The page's own search box and tab start from those, so the user lands on that order.
// The dashboard cards add ?due=<today|overdue> and one ?crm= / ?location= per picked filter value.
// Client-side only; on the server (or with no / unknown params) it returns the neutral defaults.
export function stageDeepLink(): { q: string; tab: string | null; due: Due; crms: string[]; locations: string[] } {
  if (typeof window === "undefined") return { q: "", tab: null, due: "all", crms: [], locations: [] }
  const sp = new URLSearchParams(window.location.search)
  const tab = sp.get("tab")
  const due = sp.get("due")
  return {
    q: (sp.get("q") || "").slice(0, 100),
    tab: tab === "pending" || tab === "history" || tab === "material-received" || tab === "payment-against-pi" ? tab : null,
    due: due === "today" || due === "overdue" ? due : "all",
    crms: sp.getAll("crm"),
    locations: sp.getAll("location"),
  }
}

export type Due = "all" | "today" | "overdue"
const istDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d)

// Same split as the dashboard (Database/114): planned on today's IST date, or on an earlier one.
// overdueSince (YYYY-MM-DD): work planned before that day never counts as overdue.
export function matchesDue(planned: string | null | undefined, due: Due, overdueSince = ""): boolean {
  if (due === "all") return true
  if (!planned) return false
  const day = istDay(new Date(planned))
  const today = istDay(new Date())
  return due === "today" ? day === today : day < today && day >= overdueSince
}

// Dashboard rule for a picked CRM / location: nothing picked = all, and a row without a value always counts.
export const matchesPick = (value: string | null | undefined, picked: string[]) => !picked.length || !value || picked.includes(value)
