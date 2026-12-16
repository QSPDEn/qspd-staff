// Data access for the payroll worksheet. Every write goes through a security-definer RPC that re-checks it.
import { supabase } from '../supabase'
import type { FormulaStatus, PayItem, Profile, Rate } from './worksheet'
import type { ScanDay, ScanProposal } from './scanBridge'

export type Period = {
  id: string; name: string; start_date: string; end_date: string; pay_date: string | null; status: 'draft' | 'published'
  payroll_status: 'draft' | 'reviewed' | 'closed' | 'paid'
  /** Company reporting month (26 prev–10 + 11–25 cycle) and the internal deadline to send it to the accountant. */
  company_report_month: string | null; company_report_month_confirmed: boolean; company_report_due: string | null
  /** Statutory SSO filing month: empty until the accountant confirms it (never copied from the company month). */
  statutory_sso_month: string | null; statutory_sso_note: string | null; statutory_confirmed_at: string | null; statutory_remit_due: string | null
}
export type PayPerson = { id: string; employee_code: string; full_name: string; department: string | null; active: boolean; hired_on: string | null; left_on: string | null }
export type ProfileRow = Profile & {
  id: string; employee_id: string; rest_weekdays: number[] | null; tax_mode: 'manual' | 'none' | 'unconfirmed'
  fund_mode: 'member' | 'not_member' | 'unconfirmed'; diligence_mode: 'eligible' | 'not_eligible' | 'unconfirmed'
  payment_method: 'transfer' | 'cash' | null; confirmed_note: string | null
}
export type RateRow = Rate & {
  id: string; employee_id: string; effective_from: string; dirty_amount: number | null; position_amount: number | null
  safety_amount: number | null; extras_total_w: number | null; tuv_basis: string; source: string | null
}
export type Formula = { code: string; title: string; status: FormulaStatus; legal_source: string | null; note: string | null; enabled_note: string | null; effective_from: string | null }
export type InputRow = {
  employee_id: string; days_worked: number; holiday_worked_days: number; paid_holiday_days: number; paid_leave_days: number; unpaid_days: number; unpaid_leave_hours: number
  ot_hours: number; holiday_work_hours: number; holiday_ot_hours: number; attendance_checked: boolean; note: string | null
  updated_at: string; updated_by: string | null
  /** Figures of the last "ดึงจากสแกน" (null = never filled from scan). */
  scan_proposal: ScanProposal | null; scan_applied_at: string | null; scan_applied_by: string | null
}
export type LineRow = {
  id: string; employee_id: string; item_code: string; source: 'calc' | 'manual' | 'register'; formula_code: string | null
  quantity: number | null; rate: number | null; amount: number; register_id: string | null; note: string | null
  /** Suggested figure kept apart from the approved amount; review stamp required for every manual line. */
  suggested_amount: number | null; suggested_formula: string | null
  review_reason: string | null; evidence_ref: string | null; reviewed_by: string | null; reviewed_at: string | null
}
export type PeriodIssue = { sort: number; code: string; employee_code: string | null; message: string }
export type SsoFiling = { id: string; company_report_month: string; statutory_months: string[]; note: string; confirmed_by: string | null; confirmed_at: string }

/** Open items of a period; the period may only be marked reviewed when this is empty. */
/** What the active scanner rows propose per person for a period (payroll only). */
export async function loadScanProposals(periodId: string): Promise<Map<string, ScanProposal>> {
  const r = await supabase.rpc('scan_payroll_proposals', { p_period_id: periodId })
  return new Map((must(r) as { employee_id: string; proposal: ScanProposal }[]).map((x) => [x.employee_id, x.proposal]))
}
export async function loadScanDays(periodId: string, employeeId: string): Promise<ScanDay[]> {
  const r = await supabase.rpc('scan_payroll_days', { p_period_id: periodId, p_employee_id: employeeId })
  return (must(r) as ScanDay[]).map((d) => ({ ...d, in_time: d.in_time?.slice(0, 5) ?? null, out_time: d.out_time?.slice(0, 5) ?? null,
    ot_count: d.ot_count === null ? null : Number(d.ot_count), worked_days: Number(d.worked_days), ot_hours: Number(d.ot_hours),
    holiday_hours: Number(d.holiday_hours), holiday_ot_hours: Number(d.holiday_ot_hours) }))
}
export type Holiday = { id: string; holiday_date: string; name: string; note: string | null }
export async function loadHolidays(): Promise<Holiday[]> {
  return must(await supabase.from('company_holidays').select('*').order('holiday_date', { ascending: false })) as Holiday[]
}

export async function loadIssues(periodId: string): Promise<PeriodIssue[]> {
  const r = await supabase.rpc('payroll_period_issues', { p_period_id: periodId })
  if (r.error) throw r.error
  return (r.data ?? []) as PeriodIssue[]
}
export type Payment = {
  id: string; period_id: string; employee_id: string; net_due: number; paid_amount: number; difference: number
  method: 'transfer' | 'cash'; reference: string | null; paid_on: string; status: 'paid' | 'reversed'; difference_note: string | null
}
export type SsoContext = { employee_id: string; prev_base: number; prev_sso: number; open_periods: string | null }
export type DiligenceResult = {
  id: string; employee_id: string; round_month: string; period1_status: string; period2_status: string
  result: 'pass' | 'fail' | 'pending' | 'needs_decision'; streak_before: number | null; streak_after: number | null
  amount: number | null; reasons: Record<string, unknown>[]; status: 'current' | 'superseded'; needs_review: boolean
  note: string | null; created_at: string
}
export type Loan = {
  id: string; contract_no: string; employee_id: string; principal: number; installment_amount: number; installments: number
  interest_note: string; consent_note: string; approved_on: string; status: string; balance: number; paid_installments: number
}
export type Advance = { id: string; doc_no: string; employee_id: string; advanced_on: string; amount: number; deduct_period_id: string | null; note: string | null }
export type Snack = { id: string; employee_id: string; bought_on: string; description: string; amount: number; note: string | null }
export type Ledger = { id: number; at: string; kind: 'loan' | 'advance' | 'snack'; employee_id: string; ref_id: string; entry: string; amount: number; note: string | null }
export type Ytd = { employee_id: string; tax_year: number; income: number; sso: number; tax: number; fund_employee: number }

function must<T>(r: { data: T | null; error: { message: string } | null }): T {
  if (r.error) throw r.error
  return r.data as T
}

export async function loadBase() {
  const [periods, people, profiles, rates, items, formulas, settings] = await Promise.all([
    supabase.from('pay_periods').select('*').order('start_date', { ascending: false }),
    supabase.rpc('payroll_people'),
    supabase.from('payroll_profiles').select('*'),
    supabase.from('pay_rates').select('*').order('effective_from', { ascending: false }),
    supabase.from('pay_items').select('*').order('sort'),
    supabase.from('formula_rules').select('*').order('code'),
    supabase.from('settings').select('normal_hours_per_day, weekly_rest_dow').single(),
  ])
  return {
    periods: must(periods) as Period[],
    people: must(people) as PayPerson[],
    profiles: must(profiles) as ProfileRow[],
    rates: (must(rates) as RateRow[]).map(numify),
    items: must(items) as (PayItem & { active: boolean; condition_note: string | null; slip_field: string })[],
    formulas: must(formulas) as Formula[],
    normalHours: Number(settings.data?.normal_hours_per_day ?? 8),
    restDow: Number(settings.data?.weekly_rest_dow ?? 0),
  }
}

export async function loadPeriod(p: Period) {
  const [inputs, lines, payments, ctx, ytd] = await Promise.all([
    supabase.from('payroll_inputs').select('*').eq('period_id', p.id),
    supabase.from('payroll_lines').select('*').eq('period_id', p.id),
    supabase.from('payroll_payments').select('*').eq('period_id', p.id).order('created_at'),
    supabase.rpc('payroll_sso_context', { p_period_id: p.id }),
    supabase.from('payroll_ytd').select('*').eq('tax_year', Number((p.pay_date ?? p.end_date).slice(0, 4))),
  ])
  return {
    inputs: (must(inputs) as InputRow[]).map(numify),
    lines: (must(lines) as LineRow[]).map(numify),
    payments: (must(payments) as Payment[]).map(numify),
    sso: (must(ctx) as SsoContext[]).map(numify),
    ytd: (must(ytd) as Ytd[]).map(numify),
  }
}

export async function loadRegisters() {
  const [loans, advances, snacks, ledger] = await Promise.all([
    supabase.from('loan_status').select('*').order('contract_no'),
    supabase.from('advances').select('*').order('advanced_on', { ascending: false }),
    supabase.from('snack_purchases').select('*').order('bought_on', { ascending: false }),
    supabase.from('debt_ledger').select('*').order('id', { ascending: false }),
  ])
  const led = (must(ledger) as Ledger[]).map(numify)
  const balance = new Map<string, number>()
  for (const l of led) balance.set(l.ref_id, Math.round(((balance.get(l.ref_id) ?? 0) + l.amount) * 100) / 100)
  return {
    loans: (must(loans) as Loan[]).map(numify),
    advances: (must(advances) as Advance[]).map(numify),
    snacks: (must(snacks) as Snack[]).map(numify),
    ledger: led,
    balance,
  }
}

export async function loadDiligence(roundMonth?: string) {
  let q = supabase.from('diligence_results').select('*').order('created_at', { ascending: false })
  if (roundMonth) q = q.eq('round_month', roundMonth)
  return (must(await q) as DiligenceResult[]).map(numify)
}

/** PostgREST returns numeric as string; turn numeric-looking fields into numbers. */
const NUMERIC = new Set(['monthly_salary', 'daily_wage', 'allowance_per_day', 'skill_per_day', 'dirty_amount', 'position_amount',
  'safety_amount', 'extras_total_w', 'days_worked', 'holiday_worked_days', 'paid_holiday_days', 'paid_leave_days', 'unpaid_days', 'ot_hours',
  'holiday_work_hours', 'holiday_ot_hours', 'unpaid_leave_hours', 'sso_base', 'fund_base', 'fund_employee', 'fund_employer', 'employee_total', 'employer_total', 'quantity', 'rate', 'amount', 'suggested_amount', 'net_due', 'paid_amount', 'difference', 'prev_base',
  'prev_sso', 'income', 'sso', 'tax', 'fund_employee', 'principal', 'installment_amount', 'balance'])
export function numify<T>(r: T): T {
  const o = { ...(r as Record<string, unknown>) }
  for (const k of Object.keys(o)) if (NUMERIC.has(k) && o[k] !== null && o[k] !== undefined) o[k] = Number(o[k])
  return o as T
}

/** Latest rate effective on or before a date. */
export function rateOn(rates: RateRow[], employeeId: string, date: string): RateRow | null {
  return rates.filter((r) => r.employee_id === employeeId && r.effective_from <= date)
    .sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0] ?? null
}

export const PAYROLL_STATUS: Record<Period['payroll_status'], string> = {
  draft: 'ร่าง', reviewed: 'ตรวจแล้ว', closed: 'ปิดงวด (สร้างสลิปร่างแล้ว)', paid: 'จ่ายครบแล้ว',
}
export const FORMULA_STATUS: Record<FormulaStatus, string> = {
  enabled: 'เปิดใช้กับเงินจริง', needs_confirmation: 'รอยืนยัน (แสดงค่าแนะนำ ต้องกรอกเอง)', pending: 'รอตรวจเงื่อนไข',
}
export const FLAG: Record<string, string> = { yes: 'ใช่', no: 'ไม่', pending: 'รอตรวจเงื่อนไข' }

export type SsoReportRow = { company_report_month: string; company_report_due: string; statutory_sso_month: string | null
  statutory_remit_due: string | null; statutory_sso_note: string | null; employee_id: string; period_id: string
  period_name: string; start_date: string; end_date: string; pay_date: string | null; payroll_status: string; period_no: number | null
  sso_base: number; sso: number }
export type FundReportRow = { deduction_month: string; remit_due: string; employee_id: string; period_id: string; period_name: string
  pay_date: string | null; payroll_status: string; fund_base: number; fund_employee: number; fund_employer: number }
export type FundRemittance = { id: string; deduction_month: string; due_date: string; employee_total: number; employer_total: number
  remitted_on: string | null; reference: string | null; note: string | null }

export async function loadReports(month: string) {
  const year = month.slice(0, 4)
  const [sso, fund, fundYear, rem, filing] = await Promise.all([
    supabase.from('sso_period_report').select('*').eq('company_report_month', month),
    supabase.from('fund_period_report').select('*').eq('deduction_month', month),
    supabase.from('fund_period_report').select('employee_id, fund_employee, fund_employer, payroll_status').gte('deduction_month', `${year}-01-01`).lte('deduction_month', month),
    supabase.from('fund_remittances').select('*').order('deduction_month', { ascending: false }),
    supabase.from('sso_filings').select('*').eq('company_report_month', month),
  ])
  return {
    sso: (must(sso) as SsoReportRow[]).map(numify),
    fund: (must(fund) as FundReportRow[]).map(numify),
    fundYear: (must(fundYear) as FundReportRow[]).map(numify),
    remittances: (must(rem) as FundRemittance[]).map(numify),
    filing: ((must(filing) as SsoFiling[])[0]) ?? null,
  }
}
