// Money is kept in integer satang so sums never drift. Net pay is never truncated.

export type Satang = number

export function toSatang(baht: number | string | null | undefined): Satang {
  if (baht === null || baht === undefined || baht === '') return 0
  const n = typeof baht === 'number' ? baht : Number(String(baht).replace(/,/g, ''))
  if (!Number.isFinite(n)) throw new Error(`not a number: ${baht}`)
  return Math.round(n * 100 + (n >= 0 ? 1e-9 : -1e-9))
}

export const toBaht = (s: Satang): number => s / 100

/** Half-up to the satang, for amounts like 13 × 187.5 or hours × hourly rate. */
export function roundSatang(baht: number): Satang {
  return Math.sign(baht) * Math.round(Math.abs(baht) * 100 + 1e-7)
}

export function fmtBaht(s: Satang): string {
  return (s / 100).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export const sum = (xs: Satang[]): Satang => xs.reduce((a, b) => a + b, 0)
