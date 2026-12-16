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

/** R_DAY / S_DAY: per-person per-day rate × days actually worked, including days worked on a holiday or rest day (user, 16 Dec 2026); paid leave and paid holidays not worked are excluded. */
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

// ---- W2: unpaid leave of monthly staff (company policy confirmed 12 Dec 2026; off for real money until enabled
// with a start date). Day = salary ÷ 30, hour = salary ÷ 30 ÷ 8. Leave is counted in REAL hours.

export type WorkDay = { start: string; breakStart: string; breakEnd: string; end: string }   // 'HH:MM'
export const STANDARD_DAY: WorkDay = { start: '08:30', breakStart: '12:00', breakEnd: '13:00', end: '17:30' }

const mins = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m }

/**
 * Paid-time hours inside the leave ranges of ONE day: clamped to the work day, break excluded,
 * overlapping ranges merged (no double count). Morning 08:30–12:00 = 3.5 h, afternoon 13:00–17:30 = 4.5 h.
 */
export function leaveHoursInDay(ranges: [string, string][], day: WorkDay = STANDARD_DAY): number {
  const work: [number, number][] = [[mins(day.start), mins(day.breakStart)], [mins(day.breakEnd), mins(day.end)]]
  const r = ranges.map(([a, b]) => [mins(a), mins(b)] as [number, number]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  const merged: [number, number][] = []
  for (const x of r) {
    const last = merged[merged.length - 1]
    if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1])
    else merged.push([...x])
  }
  let total = 0
  for (const [a, b] of merged) for (const [ws, we] of work) total += Math.max(0, Math.min(b, we) - Math.max(a, ws))
  return total / 60
}

/**
 * Total unpaid-leave hours for a period from approved, checked leave entries. Only working days count:
 * a holiday or rest day between leave days is never deducted. The same date twice is merged, not added.
 */
export function unpaidLeaveHours(entries: { date: string; ranges: [string, string][] }[], isWorkingDay: (date: string) => boolean,
                                 day: WorkDay = STANDARD_DAY): number {
  const byDate = new Map<string, [string, string][]>()
  for (const e of entries) byDate.set(e.date, [...(byDate.get(e.date) ?? []), ...e.ranges])
  let h = 0
  for (const [d, r] of byDate) if (isWorkingDay(d)) h += leaveHoursInDay(r, day)
  return Math.round(h * 100) / 100
}

export function unpaidLeaveDeduction(monthlySalary: number, hours: number, normalHours = 8): Satang {
  return roundSatang((monthlySalary / 30 / normalHours) * hours)
}

/** W2: this period's salary = half the monthly salary − pay for confirmed unpaid leave hours. */
export function w2Salary(monthlySalary: number, unpaidHours: number, normalHours = 8): Satang {
  return monthlyHalf(monthlySalary) - unpaidLeaveDeduction(monthlySalary, unpaidHours, normalHours)
}

/** Cases the W2 formula must NOT cover (W4: separate method, examples for review, manual amount meanwhile). */
export function w2Exclusions(p: { periodStart: string; periodEnd: string; hiredOn?: string | null; leftOn?: string | null
  rateChangedInPeriod?: boolean; unpaidHours: number; periodWorkHours: number }): string[] {
  const out: string[] = []
  if (p.hiredOn && p.hiredOn > p.periodStart && p.hiredOn <= p.periodEnd) out.push('เข้างานกลางงวด')
  if (p.leftOn && p.leftOn >= p.periodStart && p.leftOn < p.periodEnd) out.push('ลาออกกลางงวด')
  if (p.rateChangedInPeriod) out.push('เปลี่ยนเงินเดือนกลางงวด')
  if (p.periodWorkHours > 0 && p.unpaidHours >= p.periodWorkHours) out.push('ลาไม่รับค่าจ้างทั้งงวด/ทั้งเดือน')
  return out
}
