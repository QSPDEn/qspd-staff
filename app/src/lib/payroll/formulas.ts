// General-staff pay formulas (codes match the formula register and staff.formula_rules).
// A formula that is not enabled only produces a SUGGESTION; payroll must type the checked amount.
import { roundSatang, type Satang } from './money'

export type PayBasis = 'monthly' | 'daily' | 'manual'

/** W1: monthly staff get half the monthly salary per half-month period. */
export function monthlyHalf(monthlySalary: number): Satang {
  return roundSatang(monthlySalary / 2)
}

/** W3: daily rate × (days worked + paid holidays + paid leave days entered by HR). */
export function dailyWage(dailyRate: number, payableDays: number): Satang {
  return roundSatang(dailyRate * payableDays)
}

/** R_DAY / S_DAY: per-person per-day rate × days actually worked (paid leave and holidays excluded). */
export function perDayWorked(ratePerDay: number, daysWorked: number): Satang {
  return roundSatang(ratePerDay * daysWorked)
}

/** H1 / H2 (LPA s.68): hourly rate from the wage that counts for OT. Not rounded: rounding happens once, on the amount. */
export function hourlyRate(basis: PayBasis, otBase: number, normalHours = 8): number {
  if (normalHours <= 0) throw new Error('normal hours must be positive')
  if (basis === 'monthly') return otBase / 30 / normalHours
  if (basis === 'daily') return otBase / normalHours
  throw new Error('manual pay basis has no hourly rate')
}

export const MIN_MULTIPLIER = { O1: 1.5, D1: 1, D2: 2, O2: 3 } as const
export type OtCode = keyof typeof MIN_MULTIPLIER

/**
 * O1 / D1 / D2 / O2: raw hours × hourly rate × multiplier, applied ONCE.
 * A higher existing multiplier is kept; a lower one than the legal minimum is refused.
 */
export function overtimePay(code: OtCode, hours: number, hourly: number, multiplier: number = MIN_MULTIPLIER[code]): Satang {
  if (hours < 0) throw new Error('hours must not be negative')
  if (multiplier < MIN_MULTIPLIER[code]) {
    throw new Error(`${code}: multiplier ${multiplier} is below the legal minimum ${MIN_MULTIPLIER[code]}`)
  }
  return roundSatang(hours * hourly * multiplier)
}

/** Holiday work (not OT): D1 if entitled to holiday pay, D2 if not. Unknown entitlement = no formula. */
export function holidayWorkCode(entitled: boolean | null): 'D1' | 'D2' | null {
  if (entitled === null) return null
  return entitled ? 'D1' : 'D2'
}

/**
 * W2 PROPOSAL ONLY (status 'pending', never used for real money until enabled):
 * half the monthly salary, minus monthly ÷ 30 for each calendar day in the period that is not payable
 * (before the start date, after the last day, or unpaid leave/absence). A full period stays exactly half,
 * whatever its length (15 or 16 days). See docs/payroll-worksheet-th.md for examples.
 */
export function w2Proposal(monthlySalary: number, notPayableDays: number): Satang {
  const half = monthlyHalf(monthlySalary)
  return Math.max(0, half - roundSatang((monthlySalary / 30) * notPayableDays))
}
