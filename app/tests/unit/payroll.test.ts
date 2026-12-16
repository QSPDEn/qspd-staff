import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TIERS, evaluateRound, evaluateRounds, hourlyRate, monthlyHalf, nextRound, overtimePay, perDayWorked,
  roundDates, roundPaidBy, roundS46, ssoForPeriod, companySsoMonth, ssoReportDue, ssoRemitDue, payDateMonth, suggestLines,
  suggestSso, suggestFund, toSatang, totals, leaveHoursInDay, unpaidLeaveHours, unpaidLeaveDeduction, w2Salary, w2Exclusions,
  fundRateOn, fundRemitDue, fundDeductionMonth, fundForPayment, filingBlockers, statutoryRemitDue,
  diligencePayDate, diligenceSlipNote, thDate, manualReviewMissing, type DayStatus, type PayItem, type Person,
} from '../../src/lib/payroll'
import { buildRows, guessMapping, normalizeDate } from '../../src/lib/payroll/legacy'

// ---- helpers -------------------------------------------------------------------
const iso = (d: Date) => d.toISOString().slice(0, 10)
function fill(from: string, to: string, status: DayStatus = 'worked', map = new Map<string, DayStatus>()) {
  for (let d = new Date(from + 'T00:00:00Z'); iso(d) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 0) map.set(iso(d), status)
  }
  return map
}
const person: Person = { eligible: true, hiredOn: '2020-01-01', leftOn: null, restWeekdays: [0] }

describe('diligence round dates', () => {
  it('round = 26 of previous month .. 10, plus 11 .. 25, paid on the 1st of next month', () => {
    expect(roundDates('2026-11')).toEqual({ round: '2026-11-01', p1From: '2026-10-26', p1To: '2026-11-10',
      p2From: '2026-11-11', p2To: '2026-11-25', payDate: '2026-12-01' })
  })
  it('crosses a year', () => {
    expect(roundDates('2027-01')).toMatchObject({ p1From: '2026-12-26', p2To: '2027-01-25', payDate: '2027-02-01' })
    expect(roundDates('2026-12')).toMatchObject({ payDate: '2027-01-01' })
    expect(nextRound('2026-12-01')).toBe('2027-01-01')
  })
  it('only a period ending on the 25th pays a round (once)', () => {
    expect(roundPaidBy('2026-11-25')).toBe('2026-11-01')
    expect(roundPaidBy('2026-11-10')).toBeNull()
  })
})

describe('diligence evaluation', () => {
  it('pass in both periods -> 500 for the first round', () => {
    const e = evaluateRound('2026-11', person, fill('2026-10-26', '2026-11-25'), 0)
    expect(e).toMatchObject({ period1: 'pass', period2: 'pass', result: 'pass', streakAfter: 1, amount: 500 })
  })
  it('absent in period 1 -> 0 and streak reset', () => {
    const s = fill('2026-10-26', '2026-11-25'); s.set('2026-11-03', 'absent')
    expect(evaluateRound('2026-11', person, s, 2)).toMatchObject({ period1: 'absent', period2: 'pass', result: 'fail', streakAfter: 0, amount: 0 })
  })
  it('absent in period 2 -> 0 and streak reset', () => {
    const s = fill('2026-10-26', '2026-11-25'); s.set('2026-11-20', 'absent')
    expect(evaluateRound('2026-11', person, s, 3)).toMatchObject({ period1: 'pass', period2: 'absent', result: 'fail', streakAfter: 0, amount: 0 })
  })
  it('tiers 500 -> 750 -> 1000 then hold 1000; absence resets; restart at 500 (across a year)', () => {
    const s = fill('2026-09-26', '2027-04-25')
    s.set('2027-02-03', 'absent')
    const r = evaluateRounds('2026-10', 7, person, s, 0)
    expect(r.map((x) => x.amount)).toEqual([500, 750, 1000, 1000, 0, 500, 750])
    expect(r.map((x) => x.streakAfter)).toEqual([1, 2, 3, 4, 0, 1, 2])
    expect(r.map((x) => x.payDate)).toEqual(['2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01', '2027-04-01', '2027-05-01'])
  })
  it('no scan is never absence; leave, holiday, forgot-scan and late do not disqualify', () => {
    const s = fill('2026-10-26', '2026-11-25')
    s.set('2026-11-02', 'leave'); s.set('2026-11-04', 'holiday'); s.set('2026-11-05', 'forgot_scan')
    expect(evaluateRound('2026-11', person, s, 0).result).toBe('pass')
    s.delete('2026-11-06')   // no record at all on a working day
    expect(evaluateRound('2026-11', person, s, 0)).toMatchObject({ result: 'pending', amount: null, streakAfter: null })
  })
  it('pending data -> "รอตรวจสิทธิ", nothing cut, later rounds stay pending (no reset)', () => {
    const s = fill('2026-10-26', '2026-12-25'); s.set('2026-11-14', 'pending_fix')
    const r = evaluateRounds('2026-11', 2, person, s, 1)
    expect(r.map((x) => x.result)).toEqual(['pending', 'pending'])
    expect(r.map((x) => x.amount)).toEqual([null, null])
    s.set('2026-11-14', 'worked')
    expect(evaluateRounds('2026-11', 2, person, s, 1).map((x) => x.amount)).toEqual([750, 1000])
  })
  it('opening streak carries in; unknown opening never assumes 0', () => {
    const s = fill('2026-10-26', '2026-11-25')
    expect(evaluateRound('2026-11', person, s, 2).amount).toBe(1000)
    expect(evaluateRound('2026-11', person, s, null)).toMatchObject({ result: 'pending', amount: null })
  })
  it('mid-round starter or unconfirmed eligibility -> waits for the user', () => {
    const s = fill('2026-10-26', '2026-11-25')
    expect(evaluateRound('2026-11', { ...person, hiredOn: '2026-11-01' }, s, 0).result).toBe('needs_decision')
    expect(evaluateRound('2026-11', { ...person, leftOn: '2026-11-20' }, s, 0).result).toBe('needs_decision')
    expect(evaluateRound('2026-11', { ...person, eligible: null }, s, 0).result).toBe('needs_decision')
  })
  it('rates are configurable (rule versions)', () => {
    const s = fill('2026-10-26', '2026-11-25')
    expect(evaluateRound('2026-11', person, s, 0, { tier1: 600, tier2: 800, tier3: 1200 }).amount).toBe(600)
    expect(DEFAULT_TIERS).toEqual({ tier1: 500, tier2: 750, tier3: 1000 })
  })
  it('retro edit: changing an earlier round changes the next round tier', () => {
    const s = fill('2026-09-26', '2026-12-25')
    const before = evaluateRounds('2026-10', 3, person, s, 0).map((x) => x.amount)
    s.set('2026-10-28', 'absent')   // 28 Oct belongs to period 1 of the NOVEMBER round
    const after = evaluateRounds('2026-10', 3, person, s, 0).map((x) => x.amount)
    expect(before).toEqual([500, 750, 1000])
    expect(after).toEqual([500, 0, 500])
  })
})

describe('money and wage formulas', () => {
  it('satang integers, no float drift, no truncation', () => {
    expect(toSatang('17,000.10')).toBe(1700010)
    expect(toSatang(0.1) + toSatang(0.2)).toBe(30)
  })
  it('W1 monthly half, R/S per day worked', () => {
    expect(monthlyHalf(30000)).toBe(1500000)
    expect(monthlyHalf(15001)).toBe(750050)
    expect(perDayWorked(65, 13)).toBe(84500)
  })
})

describe('W2: unpaid leave of monthly staff (policy, off for real money until it has a start date)', () => {
  it('salary 15,000: 7,500 per period; 1 full day -> 7,000; 4 hours -> minus 250', () => {
    expect(w2Salary(15000, 0)).toBe(750000)
    expect(w2Salary(15000, 8)).toBe(700000)
    expect(unpaidLeaveDeduction(15000, 4)).toBe(25000)
    expect(w2Salary(15000, 4)).toBe(725000)
  })
  it('leave in real hours: morning 3.5 h, afternoon 4.5 h, full day 8 h, break never counted', () => {
    expect(leaveHoursInDay([['08:30', '12:00']])).toBe(3.5)
    expect(leaveHoursInDay([['13:00', '17:30']])).toBe(4.5)
    expect(leaveHoursInDay([['08:30', '17:30']])).toBe(8)
    expect(leaveHoursInDay([['11:00', '14:00']])).toBe(2)     // 11-12 + 13-14, lunch excluded
    expect(leaveHoursInDay([['07:00', '08:30']])).toBe(0)     // outside work time
  })
  it('no double counting of overlapping or repeated entries', () => {
    expect(leaveHoursInDay([['08:30', '12:00'], ['10:00', '12:00']])).toBe(3.5)
    expect(unpaidLeaveHours([{ date: '2026-11-12', ranges: [['08:30', '12:00']] }, { date: '2026-11-12', ranges: [['08:30', '12:00']] }], () => true)).toBe(3.5)
  })
  it('a holiday or rest day between leave days is not deducted', () => {
    const entries = ['2026-11-14', '2026-11-15', '2026-11-16'].map((date) => ({ date, ranges: [['08:30', '17:30']] as [string, string][] }))
    const sunday = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay() !== 0
    expect(unpaidLeaveHours(entries, sunday)).toBe(16)    // Sat + Mon; Sunday 15 Nov skipped
  })
  it('join / leave / salary change / whole-period leave are excluded (W4, manual for now)', () => {
    const base = { periodStart: '2026-11-11', periodEnd: '2026-11-25', unpaidHours: 0, periodWorkHours: 104 }
    expect(w2Exclusions(base)).toEqual([])
    expect(w2Exclusions({ ...base, hiredOn: '2026-11-15' })).toEqual(['เข้างานกลางงวด'])
    expect(w2Exclusions({ ...base, leftOn: '2026-11-20' })).toEqual(['ลาออกกลางงวด'])
    expect(w2Exclusions({ ...base, rateChangedInPeriod: true })).toEqual(['เปลี่ยนเงินเดือนกลางงวด'])
    expect(w2Exclusions({ ...base, unpaidHours: 104 })).toEqual(['ลาไม่รับค่าจ้างทั้งงวด/ทั้งเดือน'])
  })
})

describe('OT (multiplier applied once)', () => {
  it('monthly hourly = base ÷ 30 ÷ 8; daily hourly = base ÷ 8', () => {
    expect(hourlyRate('monthly', 15000, 8)).toBe(62.5)
    expect(hourlyRate('daily', 400, 8)).toBe(50)
  })
  it('workday 1.5x, holiday OT 3x, never 6x', () => {
    expect(overtimePay('O1', 2, 50)).toBe(15000)
    expect(overtimePay('O2', 2, 50)).toBe(30000)   // 2 h × 50 × 3 = 300, not 600
  })
  it('higher existing multiplier kept, lower than the legal minimum refused', () => {
    expect(overtimePay('O1', 1, 50, 2)).toBe(10000)
    expect(() => overtimePay('O1', 1, 50, 1.25)).toThrow()
  })
})

describe('social security', () => {
  it('s.46 rounding: 0.50 up, below dropped', () => {
    expect(roundS46(312.5)).toBe(31300)
    expect(roundS46(312.49)).toBe(31200)
  })
  it('875 is a ceiling, not a target; base below 1,650 uses 1,650', () => {
    expect(ssoForPeriod({ month: '2026-11-01', thisPeriodBase: toSatang(6250), prevBase: 0, prevDeducted: 0 }).thisPeriod).toBe(31300)
    expect(ssoForPeriod({ month: '2026-11-01', thisPeriodBase: toSatang(40000), prevBase: 0, prevDeducted: 0 }).thisPeriod).toBe(87500)
    expect(ssoForPeriod({ month: '2026-11-01', thisPeriodBase: toSatang(1000), prevBase: 0, prevDeducted: 0 }).thisPeriod).toBe(8300)
  })
  it('second period of the same SSO month deducts only the remainder; over-deduction reported', () => {
    const r = ssoForPeriod({ month: '2026-11-01', thisPeriodBase: toSatang(9000), prevBase: toSatang(9000), prevDeducted: toSatang(450) })
    expect(r).toMatchObject({ monthTotal: 87500, thisPeriod: 42500, over: 0 })
    const o = ssoForPeriod({ month: '2026-11-01', thisPeriodBase: 0, prevBase: toSatang(5000), prevDeducted: toSatang(875) })
    expect(o).toMatchObject({ thisPeriod: 0, over: 62500 })
  })
  it('base ceiling follows the effective date', () => {
    expect(ssoForPeriod({ month: '2029-01-01', thisPeriodBase: toSatang(40000), prevBase: 0, prevDeducted: 0 }).monthTotal).toBe(100000)
    expect(ssoForPeriod({ month: '2032-01-01', thisPeriodBase: toSatang(40000), prevBase: 0, prevDeducted: 0 }).monthTotal).toBe(115000)
  })
  it('company SSO month: 26 Oct-10 Nov + 11-25 Nov = November; report by 5 Dec; remit due 15 Dec', () => {
    expect(companySsoMonth('2026-11-10')).toBe('2026-11-01')
    expect(companySsoMonth('2026-11-25')).toBe('2026-11-01')
    expect(ssoReportDue('2026-11-01')).toBe('2026-12-05')
    expect(ssoRemitDue('2026-11-01')).toBe('2026-12-15')
    expect(payDateMonth('2026-12-01')).toBe('2026-12-01')   // differs from the SSO month: shown as a note, not changed
  })
  it('crosses a year: 26 Dec-10 Jan = January; December report due 5 Jan', () => {
    expect(companySsoMonth('2027-01-10')).toBe('2027-01-01')
    expect(ssoReportDue('2026-12-01')).toBe('2027-01-05')
    expect(ssoRemitDue('2026-12-01')).toBe('2027-01-15')
  })
  it('month accumulation over two periods with rounding, never above the ceiling, no double deduction', () => {
    // period 1: base 6,250.30 -> 312.515 -> 313 (s.46)
    const p1 = ssoForPeriod({ month: '2026-11-01', thisPeriodBase: toSatang(6250.3), prevBase: 0, prevDeducted: 0 })
    expect(p1.thisPeriod).toBe(31300)
    // period 2: month base 12,500.50 -> 625.025 -> 625; deduct 625 - 313 = 312
    const p2 = ssoForPeriod({ month: '2026-11-01', thisPeriodBase: toSatang(6250.2), prevBase: toSatang(6250.3), prevDeducted: p1.thisPeriod })
    expect(p2).toMatchObject({ monthTotal: 62500, thisPeriod: 31200 })
    // re-running period 2 after it was saved (its own amount already counted) adds nothing
    const again = ssoForPeriod({ month: '2026-11-01', thisPeriodBase: 0, prevBase: toSatang(12500.5), prevDeducted: 62500 })
    expect(again.thisPeriod).toBe(0)
  })
})

describe('worksheet suggestions', () => {
  const formulas = { W1: 'enabled', R_DAY: 'enabled', S_DAY: 'enabled', W3: 'needs_confirmation', O1: 'needs_confirmation',
    H1: 'needs_confirmation', S1: 'needs_confirmation', S2: 'needs_confirmation' } as const
  const ctx = { formulas: { ...formulas }, normalHours: 8, sso: { month: '2026-11-01', prevBase: 0, prevDeducted: 0 } }
  const prof = { pay_group: 'general', pay_basis: 'monthly', holiday_pay_entitled: true, sso_mode: 'deduct' } as const
  const rate = { monthly_salary: 30000, daily_wage: null, allowance_per_day: 50, skill_per_day: 20 }
  const inputs = { days_worked: 13, holiday_worked_days: 0, paid_holiday_days: 0, paid_leave_days: 0, unpaid_days: 0, unpaid_leave_hours: 0, ot_hours: 4, holiday_work_hours: 0, holiday_ot_hours: 2 }

  it('enabled formulas can be saved as calc; others are suggestions only', () => {
    const l = suggestLines(prof, rate, inputs, ctx)
    const by = Object.fromEntries(l.map((x) => [x.item_code, x]))
    expect(by.WAGE_MONTHLY).toMatchObject({ amount: 1500000, canCalc: true })
    expect(by.ALLOWANCE).toMatchObject({ amount: 65000, canCalc: true })
    expect(by.SKILL).toMatchObject({ amount: 26000, canCalc: true })
    expect(by.OT_WORKDAY).toMatchObject({ amount: 75000, canCalc: false })   // 4 × 125 × 1.5
    expect(by.HOLIDAY_OT).toMatchObject({ amount: 75000, canCalc: false })   // 2 × 125 × 3
  })
  it('days worked on a holiday count for allowance and skill pay, not for the wage', () => {
    const l = suggestLines(prof, rate, { ...inputs, holiday_worked_days: 2 }, ctx)
    const by = Object.fromEntries(l.map((x) => [x.item_code, x]))
    expect(by.ALLOWANCE).toMatchObject({ quantity: 15, amount: 75000 })   // (13 + 2) × 50
    expect(by.SKILL).toMatchObject({ quantity: 15, amount: 30000 })
    expect(by.WAGE_MONTHLY).toMatchObject({ amount: 1500000 })
  })
  it('guards get no formula lines at all', () => {
    expect(suggestLines({ ...prof, pay_group: 'security_guard', pay_basis: 'manual' }, rate, inputs, ctx)).toEqual([])
  })
  it('holiday work without a confirmed entitlement is not calculated', () => {
    const l = suggestLines({ ...prof, holiday_pay_entitled: null }, rate, { ...inputs, holiday_work_hours: 8 }, ctx)
    expect(l.find((x) => x.item_code === 'HOLIDAY_WORK')).toMatchObject({ amount: 0, canCalc: false })
  })
  it('SSO uses item flags and warns about items whose SSO base is not confirmed', () => {
    const items = new Map<string, PayItem>([
      ['WAGE_MONTHLY', { code: 'WAGE_MONTHLY', name: 'เงินเดือน', kind: 'income', formula_code: 'W1', register_kind: null, in_ot_base: 'yes', in_sso_base: 'yes', taxable: 'yes', in_fund_base: 'yes', sort: 1 }],
      ['DILIGENCE', { code: 'DILIGENCE', name: 'เบี้ยขยัน', kind: 'income', formula_code: 'DILIGENCE', register_kind: 'diligence', in_ot_base: 'pending', in_sso_base: 'pending', taxable: 'yes', in_fund_base: 'pending', sort: 2 }],
      ['LOAN', { code: 'LOAN', name: 'เงินกู้', kind: 'deduction', formula_code: null, register_kind: 'loan', in_ot_base: 'no', in_sso_base: 'no', taxable: 'no', in_fund_base: 'no', sort: 3 }],
    ])
    const lines = [{ item_code: 'WAGE_MONTHLY', amount: 1500000 }, { item_code: 'DILIGENCE', amount: 75000 }, { item_code: 'LOAN', amount: 100000 }]
    const s = suggestSso(prof, lines, items, ctx)!
    expect(s.amount).toBe(75000)
    expect(s.canCalc).toBe(false)
    expect(s.note).toContain('เบี้ยขยัน')
    expect(totals(lines, items)).toMatchObject({ income: 1575000, deduction: 100000, net: 1475000 })
  })
})

describe('legacy import mapping', () => {
  it('guesses columns from Thai headers and keeps unknown ones unmapped', () => {
    expect(guessMapping('rates', ['รหัส', 'วันมีผล', 'เงินเดือน', 'เบี้ยเลี้ยง', 'อะไรก็ไม่รู้'])).toEqual(['employee_code', 'effective_from', 'monthly_salary', 'allowance_per_day', null])
  })
  it('dates: ISO, Thai Buddhist D/M/YYYY, month only', () => {
    expect(normalizeDate('26/10/2569')).toBe('2026-10-26')
    expect(normalizeDate('2569-11-01')).toBe('2026-11-01')
    expect(normalizeDate('2026-11')).toBe('2026-11-01')
  })
  it('builds rows with file row numbers, skips empty rows, reports missing required columns', () => {
    const t = [['รหัส', 'วันเริ่มงวด', 'รับสุทธิ'], ['E01', '26/10/2569', 5700], [null, null, null], ['E02', '2026-10-26', '1,000']]
    const r = buildRows('payroll_history', t, guessMapping('payroll_history', t[0] as string[]))
    expect(r.rows).toEqual([{ row: 2, employee_code: 'E01', start_date: '2026-10-26', net_pay: '5700' }, { row: 4, employee_code: 'E02', start_date: '2026-10-26', net_pay: '1,000' }])
    expect(r.missing).toEqual(['วันสิ้นสุดงวด', 'วันที่จ่าย', 'รวมรายได้'])
  })
})

describe('welfare fund (off for real money)', () => {
  it('0.25% each side from 1 Jan 2027 to 31 Dec 2031, 0.50% from 1 Jan 2032; nothing before 2027', () => {
    expect(fundRateOn('2026-12-31')).toBeNull()
    expect(fundRateOn('2027-01-01')).toMatchObject({ employee: 0.0025, employer: 0.0025 })
    expect(fundRateOn('2031-12-31')).toMatchObject({ employee: 0.0025 })
    expect(fundRateOn('2031-10-01')).toMatchObject({ employee: 0.0025 })   // not 1 Oct 2031
    expect(fundRateOn('2032-01-01')).toMatchObject({ employee: 0.005, employer: 0.005 })
  })
  it('deduction month follows the pay date; remit by the 15th of the next month (Jan 2027 -> 15 Feb 2027)', () => {
    expect(fundDeductionMonth('2027-01-16')).toBe('2027-01-01')
    expect(fundRemitDue('2027-01-01')).toBe('2027-02-15')
    expect(fundRemitDue('2027-12-01')).toBe('2028-01-15')
  })
  it('no SSO ceiling; employee and employer separate; only employee part is a deduction', () => {
    const f = fundForPayment(toSatang(40000), '2027-01-16')
    expect(f).toMatchObject({ employee: 10000, employer: 10000 })
    const items = new Map<string, PayItem>([
      ['WAGE_MONTHLY', { code: 'WAGE_MONTHLY', name: 'เงินเดือน', kind: 'income', formula_code: 'W1', register_kind: null, in_ot_base: 'yes', in_sso_base: 'yes', taxable: 'yes', in_fund_base: 'yes', sort: 1 }],
      ['DILIGENCE', { code: 'DILIGENCE', name: 'เบี้ยขยัน', kind: 'income', formula_code: 'DILIGENCE', register_kind: 'diligence', in_ot_base: 'pending', in_sso_base: 'pending', taxable: 'yes', in_fund_base: 'pending', sort: 2 }],
      ['FUND_EMPLOYEE', { code: 'FUND_EMPLOYEE', name: 'กองทุน', kind: 'deduction', formula_code: 'F1', register_kind: null, in_ot_base: 'no', in_sso_base: 'no', taxable: 'no', in_fund_base: 'no', sort: 3 }],
      ['FUND_EMPLOYER', { code: 'FUND_EMPLOYER', name: 'สมทบ', kind: 'employer', formula_code: 'F2', register_kind: null, in_ot_base: 'no', in_sso_base: 'no', taxable: 'no', in_fund_base: 'no', sort: 4 }],
    ])
    const s = suggestFund([{ item_code: 'WAGE_MONTHLY', amount: 1500000 }, { item_code: 'DILIGENCE', amount: 50000 }], items, '2027-01-16')
    expect(s.map((x) => [x.item_code, x.amount, x.canCalc])).toEqual([['FUND_EMPLOYEE', 3750, false], ['FUND_EMPLOYER', 3750, false]])
    expect(s[0].note).toContain('เบี้ยขยัน')
    const t = totals([{ item_code: 'WAGE_MONTHLY', amount: 1500000 }, { item_code: 'FUND_EMPLOYEE', amount: 3750 }, { item_code: 'FUND_EMPLOYER', amount: 3750 }], items)
    expect(t).toMatchObject({ net: 1496250, employer: 3750 })
  })
})

describe('worksheet uses W2 only when policy has started and no exclusion applies', () => {
  const prof = { pay_group: 'general', pay_basis: 'monthly', holiday_pay_entitled: true, sso_mode: 'deduct' } as const
  const rate = { monthly_salary: 15000, daily_wage: null, allowance_per_day: null, skill_per_day: null }
  const inp = { days_worked: 12, paid_holiday_days: 0, paid_leave_days: 0, unpaid_days: 0, unpaid_leave_hours: 4, ot_hours: 0, holiday_work_hours: 0, holiday_ot_hours: 0 }
  const period = { start: '2026-11-11', end: '2026-11-25', payDate: '2026-12-01', workHours: 104 }
  const person = { hiredOn: '2020-01-01', leftOn: null, rateChangedInPeriod: false }
  it('suggests 7,250 but not calculable before the policy start date', () => {
    const l = suggestLines(prof, rate, inp, { formulas: { W2: 'enabled' }, normalHours: 8, period, person, w2From: null })
    expect(l[0]).toMatchObject({ item_code: 'WAGE_MONTHLY', formula_code: 'W2', amount: 725000, canCalc: false })
    const ok = suggestLines(prof, rate, inp, { formulas: { W2: 'enabled' }, normalHours: 8, period, person, w2From: '2026-11-01' })
    expect(ok[0].canCalc).toBe(true)
  })
  it('mid-period starter gets no formula line', () => {
    const l = suggestLines(prof, rate, inp, { formulas: { W2: 'enabled' }, normalHours: 8, period, person: { ...person, hiredOn: '2026-11-15' }, w2From: '2026-11-01' })
    expect(l[0]).toMatchObject({ formula_code: null, amount: 0, canCalc: false })
  })
})

describe('company reporting month vs statutory SSO month', () => {
  const p = (name: string, statutory: string | null, status = 'closed') => ({ name, statutory_sso_month: statutory, payroll_status: status })
  it('statutory remit due only from a confirmed statutory month', () => {
    expect(statutoryRemitDue(null)).toBeNull()
    expect(statutoryRemitDue('2026-12-01')).toBe('2027-01-15')
  })
  it('filing is blocked while any period lacks the accountant-confirmed statutory month', () => {
    expect(filingBlockers([p('WEEK1', null), p('WEEK2', '2026-12-01')])).toEqual(['WEEK1: บัญชียังไม่ยืนยันเดือนนำส่งตามกฎหมาย'])
    expect(filingBlockers([p('WEEK1', '2026-11-01', 'draft'), p('WEEK2', '2026-12-01')])).toEqual(['WEEK1: ยังไม่ปิดงวด'])
    expect(filingBlockers([])).toHaveLength(1)
  })
  it('filing allowed when every period is closed and confirmed, months may differ', () => {
    expect(filingBlockers([p('WEEK1', '2026-11-01'), p('WEEK2', '2026-12-01', 'paid')])).toEqual([])
  })
})

describe('diligence actual pay date', () => {
  it('round 26 Oct-25 Nov is paid with the period ending 25 Nov (1 Dec)', () => {
    const periods = [{ name: 'WEEK2 11-25 พ.ย.', end_date: '2026-11-25', pay_date: '2026-12-01' }]
    expect(diligencePayDate('2026-11-01', periods)).toEqual({ date: '2026-12-01', actual: true, periodName: 'WEEK2 11-25 พ.ย.' })
    expect(roundDates('2026-11-01').p1From).toBe('2026-10-26')
  })
  it('uses the real pay date when HR moved it earlier', () => {
    expect(diligencePayDate('2027-07-01', [{ name: 'W2', end_date: '2027-07-25', pay_date: '2027-07-31' }]).date).toBe('2027-07-31')
  })
  it('falls back to the planned 1st of next month (crosses year)', () => {
    expect(diligencePayDate('2026-12-01', [])).toEqual({ date: '2027-01-01', actual: false, periodName: null })
  })
  it('slip note matches the database note', () => {
    expect(thDate('2026-12-01')).toBe('1 ธ.ค. 2569')
    expect(diligenceSlipNote('2026-11-01', '2026-12-01')).toBe('เบี้ยขยันรอบ 26 ต.ค. 2569–25 พ.ย. 2569 จ่าย 1 ธ.ค. 2569')
    expect(diligenceSlipNote('2027-01-01', '2027-02-01')).toBe('เบี้ยขยันรอบ 26 ธ.ค. 2569–25 ม.ค. 2570 จ่าย 1 ก.พ. 2570')
  })
})

describe('manual verified amounts', () => {
  it('needs reason and evidence; calc/register lines do not', () => {
    expect(manualReviewMissing({ source: 'manual', review_reason: '', evidence_ref: '' })).toBe(true)
    expect(manualReviewMissing({ source: 'manual', review_reason: 'ตรวจกับใบลงเวลา', evidence_ref: '' })).toBe(true)
    expect(manualReviewMissing({ source: 'manual', review_reason: 'ตรวจกับใบลงเวลา', evidence_ref: 'TS-11' })).toBe(false)
    expect(manualReviewMissing({ source: 'calc', review_reason: null, evidence_ref: null })).toBe(false)
  })
})
