import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TIERS, evaluateRound, evaluateRounds, hourlyRate, monthlyHalf, nextRound, overtimePay, perDayWorked,
  roundDates, roundPaidBy, roundS46, ssoForPeriod, ssoMonthOptions, suggestLines, suggestSso, toSatang, totals,
  w2Proposal, type DayStatus, type PayItem, type Person,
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
  it('W2 proposal (not enabled): half − monthly ÷ 30 × days not payable', () => {
    expect(w2Proposal(30000, 0)).toBe(1500000)       // full period, 15 or 16 days
    expect(w2Proposal(30000, 2)).toBe(1300000)       // 2 unpaid days
    expect(w2Proposal(30000, 6)).toBe(900000)        // started on day 7 of the period
    expect(w2Proposal(30000, 20)).toBe(0)            // never negative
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
  it('SSO month options: pay-date month vs cut-off month shown side by side', () => {
    expect(ssoMonthOptions('2026-11-25', '2026-12-01')).toEqual({ byPayDate: '2026-12-01', byCutoff: '2026-11-01' })
    expect(ssoMonthOptions('2026-11-10', '2026-11-16')).toEqual({ byPayDate: '2026-11-01', byCutoff: '2026-11-01' })
  })
})

describe('worksheet suggestions', () => {
  const formulas = { W1: 'enabled', R_DAY: 'enabled', S_DAY: 'enabled', W3: 'needs_confirmation', O1: 'needs_confirmation',
    H1: 'needs_confirmation', S1: 'needs_confirmation', S2: 'needs_confirmation' } as const
  const ctx = { formulas: { ...formulas }, normalHours: 8, sso: { month: '2026-11-01', prevBase: 0, prevDeducted: 0 } }
  const prof = { pay_group: 'general', pay_basis: 'monthly', holiday_pay_entitled: true, sso_mode: 'deduct' } as const
  const rate = { monthly_salary: 30000, daily_wage: null, allowance_per_day: 50, skill_per_day: 20 }
  const inputs = { days_worked: 13, paid_holiday_days: 0, paid_leave_days: 0, unpaid_days: 0, ot_hours: 4, holiday_work_hours: 0, holiday_ot_hours: 2 }

  it('enabled formulas can be saved as calc; others are suggestions only', () => {
    const l = suggestLines(prof, rate, inputs, ctx)
    const by = Object.fromEntries(l.map((x) => [x.item_code, x]))
    expect(by.WAGE_MONTHLY).toMatchObject({ amount: 1500000, canCalc: true })
    expect(by.ALLOWANCE).toMatchObject({ amount: 65000, canCalc: true })
    expect(by.SKILL).toMatchObject({ amount: 26000, canCalc: true })
    expect(by.OT_WORKDAY).toMatchObject({ amount: 75000, canCalc: false })   // 4 × 125 × 1.5
    expect(by.HOLIDAY_OT).toMatchObject({ amount: 75000, canCalc: false })   // 2 × 125 × 3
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
