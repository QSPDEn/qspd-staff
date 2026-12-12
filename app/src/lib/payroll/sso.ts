// Social security (S1/S2). Base limits are effective-dated (staff.sso_rules); rounding per SSA s.46.
import { type Satang } from './money'

export type SsoRule = { from: string; to: string | null; minBase: number; maxBase: number; rate: number }

export const SSO_RULES: SsoRule[] = [
  { from: '2026-01-01', to: '2028-12-31', minBase: 1650, maxBase: 17500, rate: 0.05 },
  { from: '2029-01-01', to: '2031-12-31', minBase: 1650, maxBase: 20000, rate: 0.05 },
  { from: '2032-01-01', to: null, minBase: 1650, maxBase: 23000, rate: 0.05 },
]

export function ssoRuleFor(month: string, rules: SsoRule[] = SSO_RULES): SsoRule {
  const r = rules.find((x) => x.from <= month && (x.to === null || month <= x.to))
  if (!r) throw new Error(`no social security rule for ${month}`)
  return r
}

/** SSA s.46: a fraction of 0.50 baht or more rounds up to 1 baht; less is dropped. Returns satang (whole baht). */
export function roundS46(baht: number): Satang {
  const whole = Math.floor(baht + 1e-9)
  return (baht - whole >= 0.5 - 1e-9 ? whole + 1 : whole) * 100
}

export type SsoInput = {
  month: string                // SSO month 'YYYY-MM-01' (chosen per period, confirmed by payroll)
  thisPeriodBase: Satang       // items with in_sso_base = yes, this period
  prevBase: Satang             // same SSO month, other periods + legacy history
  prevDeducted: Satang         // SSO already deducted in the same SSO month
  rules?: SsoRule[]
}

export type SsoResult = { monthBase: Satang; cappedBase: Satang; monthTotal: Satang; thisPeriod: Satang; over: Satang }

/** S2: this period = month total − already deducted, never below 0 (an over-deduction is reported, not hidden). */
export function ssoForPeriod(i: SsoInput): SsoResult {
  const rule = ssoRuleFor(i.month, i.rules)
  const monthBase = i.prevBase + i.thisPeriodBase
  const cappedBaht = Math.min(Math.max(monthBase / 100, rule.minBase), rule.maxBase)
  const monthTotal = roundS46(cappedBaht * rule.rate)
  const diff = monthTotal - i.prevDeducted
  return {
    monthBase,
    cappedBase: Math.round(cappedBaht * 100),
    monthTotal,
    thisPeriod: Math.max(0, diff),
    over: Math.max(0, -diff),
  }
}

/**
 * SSO month PROPOSAL for review (not a decided rule): SSA s.47 says contributions are deducted each time
 * wages are paid and remitted by the 15th of the next month, which points to the PAY-DATE month.
 * The current Excel groups by the CUT-OFF month. Both are shown; payroll confirms per period.
 */
export function ssoMonthOptions(endDate: string, payDate: string): { byPayDate: string; byCutoff: string } {
  return { byPayDate: payDate.slice(0, 7) + '-01', byCutoff: endDate.slice(0, 7) + '-01' }
}
