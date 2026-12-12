// กองทุนสงเคราะห์ลูกจ้าง. Rates: ministerial regulation B.E. 2569 (0.25% each side 1 Jan 2027–31 Dec 2031,
// 0.50% from 1 Jan 2032). Remit by the 15th of the month after the DEDUCTION month (deducted when wages are paid).
// Off for real money until the base items, eligible people and rounding are confirmed.
import { roundSatang, type Satang } from './money'

export type FundRate = { from: string; employee: number; employer: number }
export const FUND_RATES: FundRate[] = [
  { from: '2027-01-01', employee: 0.0025, employer: 0.0025 },
  { from: '2032-01-01', employee: 0.005, employer: 0.005 },
]

export function fundRateOn(date: string, rates: FundRate[] = FUND_RATES): FundRate | null {
  return [...rates].sort((a, b) => b.from.localeCompare(a.from)).find((r) => r.from <= date) ?? null
}

/** Deduction month = month of the pay date. Not the SSO month. */
export const fundDeductionMonth = (payDate: string) => payDate.slice(0, 7) + '-01'
export function fundRemitDue(deductionMonth: string): string {
  const y = Number(deductionMonth.slice(0, 4)); const m = Number(deductionMonth.slice(5, 7))
  return new Date(Date.UTC(y, m, 15)).toISOString().slice(0, 10)
}

/** Suggestion only: rounding is not confirmed, so the amount is rounded to the satang and flagged. No ceiling (not SSO's). */
export function fundForPayment(base: Satang, payDate: string, rates: FundRate[] = FUND_RATES):
  { employee: Satang; employer: Satang; rate: FundRate | null } {
  const rate = fundRateOn(payDate, rates)
  if (!rate) return { employee: 0, employer: 0, rate: null }
  return { employee: roundSatang((base / 100) * rate.employee), employer: roundSatang((base / 100) * rate.employer), rate }
}
