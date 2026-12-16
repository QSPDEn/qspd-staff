// Builds the suggested lines of one employee for one period. Each line says whether it may be saved as a
// calculated line (formula enabled) or is only a suggestion that payroll must check and type in.
import { dailyWage, holidayWorkCode, hourlyRate, monthlyHalf, overtimePay, perDayWorked, unpaidLeaveDeduction, w2Exclusions, w2Salary } from './formulas'
import { fundForPayment } from './fund'
import { sum, type Satang } from './money'
import { ssoForPeriod } from './sso'

export type FormulaStatus = 'enabled' | 'needs_confirmation' | 'pending'
export type Flag = 'yes' | 'no' | 'pending'
export type PayItem = {
  code: string; name: string; kind: 'income' | 'deduction' | 'employer'; formula_code: string | null
  register_kind: string | null; in_ot_base: Flag; in_sso_base: Flag; taxable: Flag; in_fund_base: Flag; sort: number
}
export type Profile = {
  pay_group: 'general' | 'security_guard' | 'contractor' | 'intern' | 'other'
  pay_basis: 'monthly' | 'daily' | 'manual'
  holiday_pay_entitled: boolean | null
  sso_mode: 'deduct' | 'none' | 'unconfirmed'
}
export type Rate = {
  monthly_salary: number | null; daily_wage: number | null; allowance_per_day: number | null; skill_per_day: number | null
}
export type Inputs = {
  days_worked: number; paid_holiday_days: number; paid_leave_days: number; unpaid_days: number
  /** Days worked on a company holiday / weekly rest day: count for R and S only (holiday pay is by hours). */
  holiday_worked_days: number
  unpaid_leave_hours: number
  ot_hours: number; holiday_work_hours: number; holiday_ot_hours: number
}
export type SuggestedLine = {
  item_code: string; formula_code: string | null; quantity: number | null; rate: number | null
  amount: Satang; canCalc: boolean; note: string
}

export const EMPTY_INPUTS: Inputs = {
  days_worked: 0, holiday_worked_days: 0, paid_holiday_days: 0, paid_leave_days: 0, unpaid_days: 0, unpaid_leave_hours: 0, ot_hours: 0, holiday_work_hours: 0, holiday_ot_hours: 0,
}

export type Context = {
  formulas: Record<string, FormulaStatus>
  normalHours: number
  sso?: { month: string; prevBase: Satang; prevDeducted: Satang } | null
  /** For W2 exclusions (join/leave/salary change/whole period). */
  period?: { start: string; end: string; payDate: string | null; workHours: number }
  person?: { hiredOn: string | null; leftOn: string | null; rateChangedInPeriod: boolean }
  /** W2 start date (formula_rules.effective_from); null = no start date yet. */
  w2From?: string | null
}

const on = (ctx: Context, code: string) => ctx.formulas[code] === 'enabled'

export function suggestLines(profile: Profile, rate: Rate | null, inp: Inputs, ctx: Context): SuggestedLine[] {
  if (profile.pay_group === 'security_guard' || profile.pay_basis === 'manual' || !rate) return []
  const out: SuggestedLine[] = []
  const add = (item_code: string, formula_code: string, quantity: number | null, r: number | null, amount: Satang, note = '') => {
    if (amount <= 0) return
    out.push({ item_code, formula_code, quantity, rate: r, amount, canCalc: on(ctx, formula_code), note })
  }

  // Wage
  if (profile.pay_basis === 'monthly' && rate.monthly_salary) {
    const excl = ctx.period ? w2Exclusions({ periodStart: ctx.period.start, periodEnd: ctx.period.end, hiredOn: ctx.person?.hiredOn,
      leftOn: ctx.person?.leftOn, rateChangedInPeriod: ctx.person?.rateChangedInPeriod, unpaidHours: inp.unpaid_leave_hours,
      periodWorkHours: ctx.period.workHours }) : []
    if (excl.length) {
      out.push({ item_code: 'WAGE_MONTHLY', formula_code: null, quantity: null, rate: rate.monthly_salary, amount: 0, canCalc: false,
        note: `${excl.join(', ')}: ไม่ใช้สูตร W1/W2 (W4 รอตรวจ) กรอกยอดที่ตรวจแล้วเอง` })
    } else if (inp.unpaid_leave_hours > 0) {
      const ded = unpaidLeaveDeduction(rate.monthly_salary, inp.unpaid_leave_hours, ctx.normalHours)
      const started = !!ctx.w2From && !!ctx.period && ctx.w2From <= ctx.period.end
      out.push({ item_code: 'WAGE_MONTHLY', formula_code: 'W2', quantity: inp.unpaid_leave_hours,
        rate: Math.round((rate.monthly_salary / 30 / ctx.normalHours) * 10000) / 10000,
        amount: Math.max(0, w2Salary(rate.monthly_salary, inp.unpaid_leave_hours, ctx.normalHours)),
        canCalc: on(ctx, 'W2') && started,
        note: `ครึ่งเดือน ${monthlyHalf(rate.monthly_salary) / 100} − ลาไม่รับค่าจ้าง ${inp.unpaid_leave_hours} ชม. (${ded / 100})`
          + (started ? '' : ' · นโยบาย W2 ยังไม่มีวันเริ่มใช้/ยังไม่มีผล') })
    } else {
      add('WAGE_MONTHLY', 'W1', 0.5, rate.monthly_salary, monthlyHalf(rate.monthly_salary))
    }
  }
  if (profile.pay_basis === 'daily' && rate.daily_wage) {
    const d = inp.days_worked + inp.paid_holiday_days + inp.paid_leave_days
    add('WAGE_DAILY', 'W3', d, rate.daily_wage, dailyWage(rate.daily_wage, d))
  }
  // Allowance and skill: days actually worked only
  const rsDays = inp.days_worked + (inp.holiday_worked_days ?? 0)
  if (rate.allowance_per_day) add('ALLOWANCE', 'R_DAY', rsDays, rate.allowance_per_day, perDayWorked(rate.allowance_per_day, rsDays))
  if (rate.skill_per_day) add('SKILL', 'S_DAY', rsDays, rate.skill_per_day, perDayWorked(rate.skill_per_day, rsDays))

  // OT: base = wage only (allowances not in the OT base unless confirmed)
  const base = profile.pay_basis === 'monthly' ? rate.monthly_salary : rate.daily_wage
  if (base) {
    const hourly = hourlyRate(profile.pay_basis, base, ctx.normalHours)
    const hCode = profile.pay_basis === 'monthly' ? 'H1' : 'H2'
    const hNote = on(ctx, hCode) ? '' : `อัตราต่อชั่วโมง (${hCode}) รอยืนยัน`
    const r2 = Math.round(hourly * 10000) / 10000
    const ot = (item: string, code: 'O1' | 'D1' | 'D2' | 'O2', hours: number) => {
      if (hours <= 0) return
      const amount = overtimePay(code, hours, hourly)
      out.push({ item_code: item, formula_code: code, quantity: hours, rate: r2, amount,
        canCalc: on(ctx, code) && on(ctx, hCode), note: hNote })
    }
    ot('OT_WORKDAY', 'O1', inp.ot_hours)
    const hw = holidayWorkCode(profile.holiday_pay_entitled)
    if (inp.holiday_work_hours > 0) {
      if (hw) ot('HOLIDAY_WORK', hw, inp.holiday_work_hours)
      else out.push({ item_code: 'HOLIDAY_WORK', formula_code: null, quantity: inp.holiday_work_hours, rate: null, amount: 0,
        canCalc: false, note: 'ยังไม่ระบุสิทธิค่าจ้างวันหยุด (D1/D2)' })
    }
    ot('HOLIDAY_OT', 'O2', inp.holiday_ot_hours)
  }
  return out
}

/** SSO suggestion from the lines already on the sheet (manual or calculated), using the item flags. */
export function suggestSso(profile: Profile, lines: { item_code: string; amount: Satang }[], items: Map<string, PayItem>,
                           ctx: Context): SuggestedLine | null {
  if (profile.sso_mode !== 'deduct' || !ctx.sso) return null
  const pendingItems = lines.filter((l) => items.get(l.item_code)?.in_sso_base === 'pending' && l.amount > 0)
  const thisBase = sum(lines.filter((l) => items.get(l.item_code)?.in_sso_base === 'yes').map((l) => l.amount))
  const r = ssoForPeriod({ month: ctx.sso.month, thisPeriodBase: thisBase, prevBase: ctx.sso.prevBase, prevDeducted: ctx.sso.prevDeducted })
  const notes = [`ฐานเดือน ${r.monthBase / 100} ยอดเดือน ${r.monthTotal / 100} หักแล้ว ${ctx.sso.prevDeducted / 100}`]
  if (r.over > 0) notes.push(`หักเกินแล้ว ${r.over / 100} ต้องคืน/ปรับ`)
  if (pendingItems.length) notes.push('มีรายการที่ยังไม่ยืนยันว่าเข้าฐานประกันสังคม: ' + pendingItems.map((l) => items.get(l.item_code)?.name).join(', '))
  return { item_code: 'SSO', formula_code: 'S2', quantity: null, rate: null, amount: r.thisPeriod,
    canCalc: on(ctx, 'S1') && on(ctx, 'S2') && pendingItems.length === 0, note: notes.join(' · ') }
}

export function totals(lines: { item_code: string; amount: Satang }[], items: Map<string, PayItem>) {
  const by = (k: PayItem['kind']) => sum(lines.filter((l) => items.get(l.item_code)?.kind === k).map((l) => l.amount))
  const income = by('income')
  const deduction = by('deduction')
  return { income, deduction, employer: by('employer'), net: income - deduction }
}

/** Welfare fund suggestion: never calculable until enabled (rounding/eligibility pending). Base = items with in_fund_base = yes. */
export function suggestFund(lines: { item_code: string; amount: Satang }[], items: Map<string, PayItem>, payDate: string): SuggestedLine[] {
  const base = sum(lines.filter((l) => items.get(l.item_code)?.in_fund_base === 'yes').map((l) => l.amount))
  const pending = lines.filter((l) => items.get(l.item_code)?.in_fund_base === 'pending' && l.amount > 0).map((l) => items.get(l.item_code)?.name)
  const f = fundForPayment(base, payDate)
  if (!f.rate) return []
  const note = `ฐาน ${base / 100} × ${f.rate.employee * 100}% · ปัดเศษ/ผู้เข้าข่ายรอยืนยัน` + (pending.length ? ` · ยังไม่ยืนยันว่าเข้าฐาน: ${pending.join(', ')}` : '')
  return [
    { item_code: 'FUND_EMPLOYEE', formula_code: 'F1', quantity: null, rate: f.rate.employee, amount: f.employee, canCalc: false, note },
    { item_code: 'FUND_EMPLOYER', formula_code: 'F2', quantity: null, rate: f.rate.employer, amount: f.employer, canCalc: false, note: 'นายจ้างสมทบ ไม่หักจากรับสุทธิ' },
  ]
}

/**
 * A manually entered (verified) amount must carry a review reason (>= 5 chars) and an evidence reference
 * before it can be saved; the server enforces the same rule and stamps reviewer + time.
 */
export function manualReviewMissing(l: { source: string; review_reason: string | null; evidence_ref: string | null }): boolean {
  return l.source === 'manual' && ((l.review_reason ?? '').trim().length < 5 || (l.evidence_ref ?? '').trim().length < 2)
}
