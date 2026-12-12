// Payroll worksheet against a LOCAL Supabase stack (real auth, PostgREST, RLS). Never point this at production.
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, describe, expect, it } from 'vitest'

const url = process.env.SUPABASE_URL ?? ''
const anonKey = process.env.SUPABASE_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_SERVICE_KEY ?? ''
const run = 'w' + Date.now().toString(36)
const PASSWORD = 'Test-password-123'
const opts = { db: { schema: 'staff' }, auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, serviceKey, opts)

type Person = { code: string; client: SupabaseClient; employeeId: string }
const P: Record<string, Person> = {}

async function person(key: string, role: string, extra: Record<string, unknown> = {}) {
  const email = `${key}.${run}@test.local`
  const code = `${key}-${run}`.toUpperCase()
  const u = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  if (u.error) throw u.error
  const e = await service.from('employees').insert({ employee_code: code, full_name: `Test ${key}`, email, role, hired_on: '2020-01-01', ...extra }).select().single()
  if (e.error) throw e.error
  const client = createClient(url, anonKey, opts)
  const s = await client.auth.signInWithPassword({ email, password: PASSWORD })
  if (s.error) throw s.error
  await client.rpc('link_my_account')
  P[key] = { code, client, employeeId: e.data.id }
}

describe.skipIf(!url || !serviceKey)('payroll worksheet', () => {
  let periodId = ''
  let loanId = ''

  beforeAll(async () => {
    await person('padm', 'admin')
    await person('ppay', 'employee')
    await person('phr', 'hr')
    await person('pemp', 'employee')
    await person('pgrd', 'employee')
    const g = await P.padm.client.from('employees').update({ can_payroll: true }).eq('id', P.ppay.employeeId)
    if (g.error) throw g.error
  }, 60_000)

  it('only payroll users see payroll tables and call payroll functions', async () => {
    for (const k of ['phr', 'pemp']) {
      expect((await P[k].client.from('formula_rules').select('code')).data).toEqual([])
      expect((await P[k].client.rpc('payroll_people')).error?.code).toBe('42501')
    }
    const f = await P.ppay.client.from('formula_rules').select('code, status').eq('code', 'W1').single()
    expect(f.data).toEqual({ code: 'W1', status: 'enabled' })
    const people = await P.ppay.client.rpc('payroll_people')
    expect((people.data as { employee_code: string }[]).some((p) => p.employee_code === P.pemp.code)).toBe(true)
  })

  it('payroll sets up profiles, rates and a loan with consent', async () => {
    const pr = await P.ppay.client.from('payroll_profiles').insert([
      { employee_id: P.pemp.employeeId, pay_group: 'general', pay_basis: 'monthly', sso_mode: 'deduct', tax_mode: 'manual', diligence_mode: 'eligible' },
      { employee_id: P.pgrd.employeeId, pay_group: 'security_guard', pay_basis: 'manual', sso_mode: 'none', tax_mode: 'none', diligence_mode: 'unconfirmed' },   // bulk insert: same keys in every row
    ])
    expect(pr.error).toBeNull()
    expect((await P.ppay.client.from('payroll_profiles').update({ diligence_mode: 'eligible' }).eq('employee_id', P.pgrd.employeeId)).error).not.toBeNull()
    const rate = await P.ppay.client.from('pay_rates').insert({ employee_id: P.pemp.employeeId, effective_from: '2026-01-01', monthly_salary: 30000, allowance_per_day: 50, source: 'test' })
    expect(rate.error).toBeNull()
    const noConsent = await P.ppay.client.from('loans').insert({ contract_no: `L-${run}-x`, employee_id: P.pemp.employeeId, principal: 3000, installment_amount: 1000, installments: 3, consent_note: '', approved_on: '2026-11-01' })
    expect(noConsent.error).not.toBeNull()
    const loan = await P.ppay.client.from('loans').insert({ contract_no: `L-${run}`, employee_id: P.pemp.employeeId, principal: 3000, installment_amount: 1000, installments: 3, consent_note: 'หนังสือยินยอม 1 พ.ย.', approved_on: '2026-11-01' }).select().single()
    expect(loan.error).toBeNull()
    loanId = loan.data.id
    expect((await P.ppay.client.from('debt_ledger').delete().eq('ref_id', loanId)).error).not.toBeNull()   // ledger is append-only
    expect((await P.ppay.client.from('loan_status').select('balance').eq('id', loanId).single()).data!.balance).toBe(3000)
  })

  it('enabled formulas save as calculated lines; pending ones and guards are refused', async () => {
    const p = await P.ppay.client.from('pay_periods').insert({ name: `26 พ.ย.-10 ธ.ค.-${run}`, period_type: 'custom', start_date: '2026-11-26', end_date: '2026-12-10', pay_date: '2026-12-16' }).select().single()
    expect(p.error).toBeNull()
    periodId = p.data.id
    const ot = await P.ppay.client.rpc('save_payroll_employee', { p_period_id: periodId, p_employee_id: P.pemp.employeeId, p_inputs: {},
      p_lines: [{ item_code: 'OT_WORKDAY', source: 'calc', formula_code: 'O1', amount: 375 }] })
    expect(ot.error?.message).toContain('ยังไม่เปิดใช้')
    const guard = await P.ppay.client.rpc('save_payroll_employee', { p_period_id: periodId, p_employee_id: P.pgrd.employeeId, p_inputs: {},
      p_lines: [{ item_code: 'WAGE_MONTHLY', source: 'calc', formula_code: 'W1', amount: 15000 }] })
    expect(guard.error?.message).toContain('รปภ.')
    const noEvidence = await P.ppay.client.rpc('save_payroll_employee', { p_period_id: periodId, p_employee_id: P.pgrd.employeeId, p_inputs: {},
      p_lines: [{ item_code: 'GUARD_PAY', source: 'manual', amount: 7500 }] })
    expect(noEvidence.error?.message).toContain('หลักฐานอ้างอิง')
    const g2 = await P.ppay.client.rpc('save_payroll_employee', { p_period_id: periodId, p_employee_id: P.pgrd.employeeId, p_inputs: {},
      p_lines: [{ item_code: 'GUARD_PAY', source: 'manual', amount: 7500, suggested_amount: 7400, review_reason: 'ตรวจกับใบลงเวลา รปภ.', evidence_ref: 'TS-G-01' }] })
    expect(g2.error).toBeNull()
    const gl = await P.ppay.client.from('payroll_lines').select('amount, suggested_amount, review_reason, evidence_ref, reviewed_at').eq('period_id', periodId).eq('employee_id', P.pgrd.employeeId).single()
    expect(gl.data).toMatchObject({ amount: 7500, suggested_amount: 7400, evidence_ref: 'TS-G-01' })
    expect(gl.data!.reviewed_at).not.toBeNull()
    // Diligence only from the evaluation register; calc amounts are recomputed by the database.
    const dil = await P.ppay.client.rpc('save_payroll_employee', { p_period_id: periodId, p_employee_id: P.pemp.employeeId, p_inputs: {},
      p_lines: [{ item_code: 'DILIGENCE', source: 'calc', formula_code: 'DILIGENCE', amount: 1000 }] })
    expect(dil.error?.message).toContain('ต้องดึงจากทะเบียน')
    const wrong = await P.ppay.client.rpc('save_payroll_employee', { p_period_id: periodId, p_employee_id: P.pemp.employeeId, p_inputs: {},
      p_lines: [{ item_code: 'WAGE_MONTHLY', source: 'calc', formula_code: 'W1', amount: 20000 }] })
    expect(wrong.error?.message).toContain('ไม่ตรงกับที่ระบบคำนวณ')
    const ok = await P.ppay.client.rpc('save_payroll_employee', { p_period_id: periodId, p_employee_id: P.pemp.employeeId, p_inputs: { days_worked: 13 },
      p_lines: [
        { item_code: 'WAGE_MONTHLY', source: 'calc', formula_code: 'W1', quantity: 0.5, rate: 30000, amount: 15000 },
        { item_code: 'ALLOWANCE', source: 'calc', formula_code: 'R_DAY', quantity: 13, rate: 50, amount: 650 },
        { item_code: 'SSO', source: 'manual', amount: 750, review_reason: 'บัญชีตรวจยอดเดือน', evidence_ref: '11-69.xlsx' },
        { item_code: 'LOAN', source: 'register', register_id: loanId, amount: 1000 },
      ] })
    expect(ok.error).toBeNull()
    expect(ok.data.net).toBe(13900)
    // Direct writes to lines are not possible.
    expect((await P.ppay.client.from('payroll_lines').update({ amount: 1 }).eq('period_id', periodId).select()).data ?? []).toEqual([])
  })

  it('review needs a confirmed SSO month; close creates slip drafts; payment cuts the loan once', async () => {
    const issues = await P.ppay.client.rpc('payroll_period_issues', { p_period_id: periodId })
    expect((issues.data as { code: string }[]).map((x) => x.code)).toEqual(expect.arrayContaining(['report_month', 'attendance']))
    expect((await P.ppay.client.rpc('set_payroll_status', { p_period_id: periodId, p_status: 'reviewed' })).error?.message).toContain('ยังตรวจไม่ครบ')
    expect((await P.ppay.client.rpc('set_company_report_month', { p_period_id: periodId, p_month: '2026-12-01', p_confirmed: true })).error).toBeNull()
    const per = await P.ppay.client.from('pay_periods').select('company_report_month, statutory_sso_month, statutory_remit_due').eq('id', periodId).single()
    expect(per.data).toEqual({ company_report_month: '2026-12-01', statutory_sso_month: null, statutory_remit_due: null })
    // Attendance check is required data: mark it, keeping the same reviewed amounts.
    const lines = (await P.ppay.client.from('payroll_lines').select('*').eq('period_id', periodId)).data!
    for (const emp of [P.pemp.employeeId, P.pgrd.employeeId]) {
      const r = await P.ppay.client.rpc('save_payroll_employee', { p_period_id: periodId, p_employee_id: emp, p_inputs: { days_worked: 13, attendance_checked: true },
        p_lines: lines.filter((l) => l.employee_id === emp) })
      expect(r.error).toBeNull()
    }
    expect((await P.ppay.client.rpc('payroll_period_issues', { p_period_id: periodId })).data).toEqual([])
    expect((await P.ppay.client.rpc('set_payroll_status', { p_period_id: periodId, p_status: 'reviewed' })).error).toBeNull()
    const close = await P.ppay.client.rpc('close_payroll_period', { p_period_id: periodId })
    expect(close.error).toBeNull()
    const drafts = await P.ppay.client.from('payslip_drafts').select('employee_id, net_pay, note').eq('period_id', periodId)
    expect(drafts.data!.find((d) => d.employee_id === P.pemp.employeeId)!.net_pay).toBe(13900)
    expect(drafts.data!.find((d) => d.employee_id === P.pgrd.employeeId)!.note).toContain('รอตรวจสูตรเฉพาะ รปภ.')
    // Filing report is blocked until the accountant confirms the statutory month.
    expect((await P.ppay.client.rpc('confirm_sso_filing', { p_month: '2026-12-01', p_note: 'ส่งบัญชีแล้ว' })).error?.message).toContain('ยังไม่ยืนยันเดือนนำส่ง')
    // Employees still see nothing until publish (PR #6 flow).
    expect((await P.pemp.client.from('payslips').select('id').eq('period_id', periodId)).data).toEqual([])

    expect((await P.ppay.client.from('loan_status').select('balance').eq('id', loanId).single()).data!.balance).toBe(3000)
    const pay = await P.ppay.client.rpc('confirm_payroll_payment', { p_period_id: periodId, p_employee_id: P.pemp.employeeId, p_paid_amount: 13900, p_method: 'transfer', p_reference: 'T1', p_paid_on: '2026-12-16' })
    expect(pay.error).toBeNull()
    expect((await P.ppay.client.from('loan_status').select('balance').eq('id', loanId).single()).data!.balance).toBe(2000)
    const again = await P.ppay.client.rpc('confirm_payroll_payment', { p_period_id: periodId, p_employee_id: P.pemp.employeeId, p_paid_amount: 13900, p_method: 'transfer', p_reference: 'T1', p_paid_on: '2026-12-01' })
    expect(again.error?.message).toContain('ห้ามจ่ายซ้ำ')
    const rev = await P.ppay.client.rpc('reverse_payroll_payment', { p_payment_id: pay.data.id, p_reason: 'โอนผิดบัญชี' })
    expect(rev.error).toBeNull()
    expect((await P.ppay.client.from('loan_status').select('balance').eq('id', loanId).single()).data!.balance).toBe(3000)
  })

  it('diligence: only HR-confirmed absence disqualifies; pending data waits', async () => {
    // Opening streak 1 as of October 2026; November round fully worked except Sundays.
    expect((await P.ppay.client.from('diligence_openings').insert({ employee_id: P.pemp.employeeId, streak: 1, as_of_round: '2026-10-01', note: 'ยกมาจากไฟล์เดิม' })).error).toBeNull()
    const days: { employee_id: string; work_date: string; status: string }[] = []
    for (let d = new Date('2026-10-26T00:00:00Z'); d <= new Date('2026-11-25T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
      if (d.getUTCDay() !== 0) days.push({ employee_id: P.pemp.employeeId, work_date: d.toISOString().slice(0, 10), status: 'worked' })
    }
    expect((await P.phr.client.from('day_statuses').insert(days.filter((x) => x.work_date !== '2026-11-12'))).error).toBeNull()
    const pending = await P.ppay.client.rpc('evaluate_diligence', { p_employee_id: P.pemp.employeeId, p_round_month: '2026-11-01' })
    expect(pending.error).toBeNull()
    expect(pending.data).toMatchObject({ result: 'pending', amount: null })
    expect((await P.phr.client.from('day_statuses').insert({ employee_id: P.pemp.employeeId, work_date: '2026-11-12', status: 'forgot_scan' })).error).toBeNull()
    const pass = await P.ppay.client.rpc('evaluate_diligence', { p_employee_id: P.pemp.employeeId, p_round_month: '2026-11-01' })
    expect(pass.data).toMatchObject({ result: 'pass', streak_after: 2, amount: 750 })
    const guard = await P.ppay.client.rpc('evaluate_diligence', { p_employee_id: P.pgrd.employeeId, p_round_month: '2026-11-01' })
    expect(guard.error?.message).toContain('รปภ.')
    // HR cannot evaluate (no pay access).
    expect((await P.phr.client.rpc('evaluate_diligence', { p_employee_id: P.pemp.employeeId, p_round_month: '2026-11-01' })).error?.code).toBe('42501')
  })

  it('legacy history import: preview, confirm, same file refused', async () => {
    const rows = [{ row: 2, employee_code: P.pemp.code, start_date: '2026-10-26', end_date: '2026-11-10', pay_date: '2026-11-16', gross_income: '15,650', sso: '780', net_pay: '14870' }]
    const sha = 'e'.repeat(63) + '1'
    const dry = await P.ppay.client.rpc('import_legacy', { p_kind: 'payroll_history', p_rows: rows, p_file_name: 'old.xlsx', p_file_sha256: sha, p_dry_run: true })
    expect(dry.data).toMatchObject({ ok: true, summary: { new: 1, duplicates: 0 } })
    expect((await P.ppay.client.rpc('import_legacy', { p_kind: 'payroll_history', p_rows: rows, p_file_name: 'old.xlsx', p_file_sha256: sha, p_dry_run: false })).error).toBeNull()
    const again = await P.ppay.client.rpc('import_legacy', { p_kind: 'payroll_history', p_rows: rows, p_file_name: 'old.xlsx', p_file_sha256: sha, p_dry_run: true })
    expect(again.data.ok).toBe(false)
    expect((await P.ppay.client.rpc('import_legacy', { p_kind: 'employees', p_rows: [{ employee_code: 'X', full_name: 'x' }], p_file_name: 'e.xlsx', p_file_sha256: sha, p_dry_run: true })).error?.code).toBe('42501')
  })
})
