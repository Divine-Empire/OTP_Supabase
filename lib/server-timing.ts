// Tiny Server-Timing helper: wrap each step of an API route in time("label", promise) and put
// header() on the response. The browser's Network tab > Timing then shows where the time went
// (e.g. access check vs DB query), which is how the slow stages are measured.
export function createTimer() {
  const marks: string[] = []
  const t0 = performance.now()
  return {
    async time<T>(label: string, work: PromiseLike<T>): Promise<T> {
      const start = performance.now()
      try {
        return await work
      } finally {
        marks.push(`${label};dur=${(performance.now() - start).toFixed(1)}`)
      }
    },
    headers(): Record<string, string> {
      return { "Server-Timing": [...marks, `total;dur=${(performance.now() - t0).toFixed(1)}`].join(", ") }
    },
  }
}
