// เบี้ยขยัน (confirmed rule, 12 Dec 2026). Mirrors staff.evaluate_diligence for preview and tests.
// Round M: period 1 = 26 of M-1 .. 10 of M, period 2 = 11 .. 25 of M; paid once with the period paid on the 1st of M+1.

export type DayStatus = 'worked' | 'absent' | 'leave' | 'holiday' | 'rest_day' | 'forgot_scan' | 'pending_fix'
export type PeriodStatus = 'pass' | 'absent' | 'pending'
export type RoundResult = 'pass' | 'fail' | 'pending' | 'needs_decision'
export type Tiers = { tier1: number; tier2: number; tier3: number }
export const DEFAULT_TIERS: Tiers = { tier1: 500, tier2: 750, tier3: 1000 }

const iso = (d: Date) => d.toISOString().slice(0, 10)
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d))

export type RoundDates = { round: string; p1From: string; p1To: string; p2From: string; p2To: string; payDate: string }

/** round = 'YYYY-MM' or 'YYYY-MM-01'. */
export function roundDates(round: string): RoundDates {
  const y = Number(round.slice(0, 4))
  const m = Number(round.slice(5, 7)) - 1
  return {
    round: iso(utc(y, m, 1)),
    p1From: iso(utc(y, m - 1, 26)),
    p1To: iso(utc(y, m, 10)),
    p2From: iso(utc(y, m, 11)),
    p2To: iso(utc(y, m, 25)),
    payDate: iso(utc(y, m + 1, 1)),
  }
}

/** The round a pay period belongs to: only a period ending on the 25th pays a round. */
export function roundPaidBy(periodEnd: string): string | null {
  return periodEnd.slice(8, 10) === '25' ? periodEnd.slice(0, 7) + '-01' : null
}

export function nextRound(round: string, n = 1): string {
  const y = Number(round.slice(0, 4))
  const m = Number(round.slice(5, 7)) - 1
  return iso(utc(y, m + n, 1))
}

function days(from: string, to: string): string[] {
  const out: string[] = []
  for (let d = new Date(from + 'T00:00:00Z'); iso(d) <= to; d.setUTCDate(d.getUTCDate() + 1)) out.push(iso(d))
  return out
}

/**
 * Only an HR-confirmed 'absent' disqualifies. A working day with no status, or 'pending_fix', makes the period pending.
 * forgot_scan, leave (any type), holiday, rest day and late arrival never disqualify here.
 */
export function periodStatus(statuses: Map<string, DayStatus>, from: string, to: string, restWeekdays: number[]):
  { status: PeriodStatus; absentDays: string[]; pendingDays: string[] } {
  const absentDays: string[] = []
  const pendingDays: string[] = []
  for (const d of days(from, to)) {
    const s = statuses.get(d)
    if (s === 'absent') absentDays.push(d)
    else if (s === 'pending_fix' || (s === undefined && !restWeekdays.includes(new Date(d + 'T00:00:00Z').getUTCDay()))) {
      pendingDays.push(d)
    }
  }
  return { status: absentDays.length ? 'absent' : pendingDays.length ? 'pending' : 'pass', absentDays, pendingDays }
}

export type Person = {
  eligible: boolean | null          // profile diligence_mode; null = unconfirmed
  hiredOn?: string | null
  leftOn?: string | null
  restWeekdays: number[]
}

export type Evaluation = RoundDates & {
  period1: PeriodStatus
  period2: PeriodStatus
  result: RoundResult
  streakBefore: number | null
  streakAfter: number | null
  amount: number | null
  reasons: string[]
}

export function tierAmount(streak: number, t: Tiers): number {
  return streak <= 0 ? 0 : streak === 1 ? t.tier1 : streak === 2 ? t.tier2 : t.tier3
}

/** streakBefore: previous round's streak after; null = unknown (pending previous round, or no opening entered). */
export function evaluateRound(round: string, person: Person, statuses: Map<string, DayStatus>, streakBefore: number | null,
                              tiers: Tiers = DEFAULT_TIERS): Evaluation {
  const r = roundDates(round)
  const p1 = periodStatus(statuses, r.p1From, r.p1To, person.restWeekdays)
  const p2 = periodStatus(statuses, r.p2From, r.p2To, person.restWeekdays)
  const reasons: string[] = []
  for (const d of [...p1.absentDays, ...p2.absentDays]) reasons.push(`ขาดงาน (HR ยืนยัน) ${d}`)
  for (const d of [...p1.pendingDays, ...p2.pendingDays]) reasons.push(`รอตรวจข้อมูลวันที่ ${d}`)

  let result: RoundResult
  if (person.eligible !== true) {
    result = 'needs_decision'
    reasons.push(person.eligible === false ? 'ไม่มีสิทธิเบี้ยขยัน' : 'ยังไม่ยืนยันสิทธิเบี้ยขยัน')
  } else if ((person.hiredOn && person.hiredOn > r.p1From) || (person.leftOn && person.leftOn < r.p2To)) {
    result = 'needs_decision'
    reasons.push('เริ่มงาน/ออกกลางรอบ รอผู้ใช้ตัดสิน')
  } else if (p1.status === 'absent' || p2.status === 'absent') {
    result = 'fail'
  } else if (p1.status === 'pending' || p2.status === 'pending') {
    result = 'pending'
  } else {
    result = 'pass'
  }

  let streakAfter: number | null = null
  let amount: number | null = null
  if (result === 'fail') {
    streakAfter = 0
    amount = 0
  } else if (result === 'pass') {
    if (streakBefore === null) {
      result = 'pending'
      reasons.push('ไม่ทราบจำนวนรอบติดต่อกันก่อนหน้า (ใส่ยอดยกมาหรือประเมินรอบก่อน)')
    } else {
      streakAfter = streakBefore + 1
      amount = tierAmount(streakAfter, tiers)
    }
  }
  return { ...r, period1: p1.status, period2: p2.status, result, streakBefore, streakAfter, amount, reasons }
}

/** Evaluates consecutive rounds, carrying the streak. A pending round leaves later rounds pending (nothing cut or reset). */
export function evaluateRounds(fromRound: string, count: number, person: Person, statuses: Map<string, DayStatus>,
                               openingStreak: number | null, tiers: Tiers = DEFAULT_TIERS): Evaluation[] {
  const out: Evaluation[] = []
  let streak = openingStreak
  for (let i = 0; i < count; i++) {
    const e = evaluateRound(nextRound(fromRound, i), person, statuses, streak, tiers)
    out.push(e)
    streak = e.result === 'pass' || e.result === 'fail' ? e.streakAfter : null
  }
  return out
}

export const RESULT_LABEL: Record<RoundResult, string> = {
  pass: 'ผ่าน', fail: 'ไม่ผ่าน (ขาดงาน)', pending: 'รอตรวจสิทธิ', needs_decision: 'รอยืนยันสิทธิ',
}

const TH_MONTH = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.']
/** Short Thai date with Buddhist year, e.g. 2026-12-01 -> "1 ธ.ค. 2569" (same format as staff.th_date). */
export function thDate(iso: string): string {
  return `${Number(iso.slice(8, 10))} ${TH_MONTH[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(0, 4)) + 543}`
}

type PayingPeriod = { name: string; end_date: string; pay_date: string | null }
export type DiligencePay = { date: string; actual: boolean; periodName: string | null }
/**
 * Actual pay date of a round: the pay date of the period ending on the 25th of the round month
 * (e.g. 26 Oct–25 Nov paid 1 Dec; moves earlier if HR set an earlier pay date for a holiday).
 * Falls back to the planned 1st of next month while that period does not exist yet.
 */
export function diligencePayDate(round: string, periods: PayingPeriod[]): DiligencePay {
  const r = roundDates(round)
  const p = periods.find((x) => x.end_date === r.p2To)
  return p?.pay_date ? { date: p.pay_date, actual: true, periodName: p.name } : { date: r.payDate, actual: false, periodName: p?.name ?? null }
}

/** Slip note for a paid round; must match close_payroll_period's note. */
export function diligenceSlipNote(round: string, payDate: string): string {
  const r = roundDates(round)
  return `เบี้ยขยันรอบ ${thDate(r.p1From)}–${thDate(r.p2To)} จ่าย ${thDate(payDate)}`
}
