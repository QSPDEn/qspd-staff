// Payslip module against a LOCAL Supabase stack (real auth, PostgREST, storage, RLS).
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, describe, expect, it } from 'vitest'

const url = process.env.SUPABASE_URL ?? ''
const anonKey = process.env.SUPABASE_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_SERVICE_KEY ?? ''
const run = 'p' + Date.now().toString(36)
const PASSWORD = 'Test-password-123'
const opts = { db: { schema: 'staff' }, auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, serviceKey, opts)
const PDF = new TextEncoder().encode('%PDF-1.4\n%test\n')
const SHA = 'a'.repeat(64)

type Person = { code: string; userId: string; client: SupabaseClient; employeeId: string }
const P: Record<string, Person> = {}

async function person(key: string, role: string, department: string | null) {
  const email = `${key}.${run}@test.local`
  const code = `${key}-${run}`
  const u = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  if (u.error) throw u.error
  const e = await service.from('employees').insert({ employee_code: code, full_name: `Test ${key}`, email, role, department }).select().single()
  if (e.error) throw e.error
  const client = createClient(url, anonKey, opts)
  const s = await client.auth.signInWithPassword({ email, password: PASSWORD })
  if (s.error) throw s.error
  await client.rpc('link_my_account')
  P[key] = { code, userId: u.data.user.id, client, employeeId: e.data.id }
}

const row = (n: number, code: string, over: Record<string, unknown> = {}) => ({
  row: n, employee_code: code, base_pay: '15,000.00', ot_pay: '1200', allowance: '500', skill_pay: '0', extra_pay: '300',
  total_income: '17000', social_security: '750', tax: '0', loan: '1000', other_deduction: '250',
  other_deduction_note: 'ค่าขนม', total_deduction: '2000', net_pay: '15000', work_days: '13', ot_hours: '8', ...over,
})

const pdfPath = (periodId: string, employeeId: string, rev: number) => `slips/${periodId}/${employeeId}/r${rev}.pdf`

describe.skipIf(!url || !serviceKey)('payslips', () => {
  let periodId = ''

  beforeAll(async () => {
    await person('admin', 'admin', null)
    await person('pay', 'employee', 'บัญชี')
    await person('hr', 'hr', null)
    await person('sup', 'supervisor', 'A')
    await person('empA', 'employee', 'A')
    await person('empB', 'employee', 'A')
  }, 60_000)

  it('only admin grants the payroll permission; HR and supervisors have no pay access', async () => {
    const byHr = await P.hr.client.from('employees').update({ can_payroll: true }).eq('id', P.pay.employeeId)
    expect(byHr.error).not.toBeNull()
    const byAdmin = await P.admin.client.from('employees').update({ can_payroll: true }).eq('id', P.pay.employeeId).select().single()
    expect(byAdmin.error).toBeNull()
    expect(byAdmin.data.can_payroll).toBe(true)
    expect((await P.hr.client.from('pay_periods').insert({ name: `x-${run}`, period_type: 'custom', start_date: '2026-11-26', end_date: '2026-12-10' })).error).not.toBeNull()
  })

  it('creates monthly and custom periods with valid dates only', async () => {
    const bad = await P.pay.client.from('pay_periods').insert({ name: `bad-${run}`, period_type: 'monthly', start_date: '2026-11-02', end_date: '2026-11-30' })
    expect(bad.error).not.toBeNull()
    const monthly = await P.pay.client.from('pay_periods').insert({ name: `พ.ย. 2569-${run}`, period_type: 'monthly', start_date: '2026-11-01', end_date: '2026-11-30', pay_date: '2026-12-01' }).select().single()
    expect(monthly.error).toBeNull()
    const custom = await P.pay.client.from('pay_periods').insert({ name: `26 พ.ย.–10 ธ.ค.-${run}`, period_type: 'custom', start_date: '2026-11-26', end_date: '2026-12-10', pay_date: '2026-12-16' }).select().single()
    expect(custom.error).toBeNull()
    periodId = custom.data.id
    const statusHack = await P.pay.client.from('pay_periods').update({ status: 'published' }).eq('id', periodId)
    expect(statusHack.error).not.toBeNull()
  })

  it('reports wrong, duplicate and unknown rows and writes nothing', async () => {
    const res = await P.pay.client.rpc('import_payslips', {
      p_period_id: periodId, p_file_name: 'bad.xlsx', p_file_sha256: SHA, p_dry_run: false,
      p_rows: [
        row(2, P.empA.code),
        row(3, P.empA.code),
        row(4, 'NOPE-' + run),
        row(5, P.empB.code, { total_income: '17001' }),
        row(6, P.sup.code, { net_pay: '14000' }),
        row(7, P.pay.code, { tax: 'abc' }),
        row(8, P.hr.code, { loan: '20000', total_deduction: '21000', net_pay: '-4000' }),
      ],
    })
    expect(res.error).toBeNull()
    expect(res.data.ok).toBe(false)
    const msgs = (res.data.errors as { row: number; message: string }[]).map((e) => `${e.row}:${e.message}`)
    expect(msgs.some((m) => m.startsWith('3:') && m.includes('ซ้ำ'))).toBe(true)
    expect(msgs.some((m) => m.startsWith('4:') && m.includes('ไม่พบ'))).toBe(true)
    expect(msgs.some((m) => m.startsWith('5:') && m.includes('รวมรายได้'))).toBe(true)
    expect(msgs.some((m) => m.startsWith('6:') && m.includes('รับสุทธิ'))).toBe(true)
    expect(msgs.some((m) => m.startsWith('7:') && m.includes('ไม่ใช่ตัวเลข'))).toBe(true)
    expect(msgs.some((m) => m.startsWith('8:') && m.includes('ติดลบ'))).toBe(true)
    expect((await P.pay.client.from('payslips').select('id').eq('period_id', periodId)).data).toEqual([])
  })

  it('dry run, then import; only payroll users can import', async () => {
    const args = { p_period_id: periodId, p_file_name: 'nov.xlsx', p_file_sha256: SHA,
      p_rows: [row(2, P.empA.code, { full_name: 'ชื่อผิด' }), row(3, P.empB.code, { base_pay: '9000', total_income: '11000', net_pay: '9000' })] }
    expect((await P.hr.client.rpc('import_payslips', args)).error).not.toBeNull()
    const dry = await P.pay.client.rpc('import_payslips', args)
    expect(dry.data.ok).toBe(true)
    expect(dry.data.summary).toMatchObject({ rows: 2, total_income: 28000, total_deduction: 4000, net_pay: 24000 })
    expect((dry.data.warnings as { message: string }[]).some((w) => w.message.includes('ไม่ตรงกับทะเบียน'))).toBe(true)
    expect((await P.pay.client.from('payslips').select('id').eq('period_id', periodId)).data).toEqual([])

    const real = await P.pay.client.rpc('import_payslips', { ...args, p_dry_run: false })
    expect(real.data.ok).toBe(true)
    const slips = await P.pay.client.from('payslips').select('*').eq('period_id', periodId)
    expect(slips.data).toHaveLength(2)
    const a = slips.data!.find((s) => s.employee_id === P.empA.employeeId)
    expect(a).toMatchObject({ base_pay: 15000, total_income: 17000, net_pay: 15000, revision: 0, other_deduction_note: 'ค่าขนม' })
  })

  it('nobody but payroll sees unpublished slips', async () => {
    for (const k of ['empA', 'hr', 'sup']) {
      expect((await P[k].client.from('payslips').select('id')).data).toEqual([])
      expect((await P[k].client.from('pay_periods').select('id').eq('id', periodId)).data).toEqual([])
    }
  })

  it('publishing needs a PDF for every slip, then employees see only their own', async () => {
    expect((await P.pay.client.rpc('publish_pay_period', { p_period_id: periodId })).error?.message).toMatch(/no PDF/)
    const slips = (await P.pay.client.from('payslips').select('*').eq('period_id', periodId)).data!
    for (const s of slips) {
      const path = pdfPath(periodId, s.employee_id, s.revision)
      expect((await P.hr.client.storage.from('staff-payroll').upload(path, PDF, { contentType: 'application/pdf' })).error).not.toBeNull()
      expect((await P.pay.client.storage.from('staff-payroll').upload(path, PDF, { contentType: 'application/pdf', upsert: true })).error).toBeNull()
      expect((await P.pay.client.rpc('set_payslip_pdf', { p_payslip_id: s.id, p_revision: s.revision + 1, p_path: path })).error).not.toBeNull()
      expect((await P.pay.client.rpc('set_payslip_pdf', { p_payslip_id: s.id, p_revision: s.revision, p_path: path })).error).toBeNull()
    }
    const pub = await P.pay.client.rpc('publish_pay_period', { p_period_id: periodId })
    expect(pub.error).toBeNull()
    expect(pub.data.status).toBe('published')

    const mine = await P.empA.client.from('payslips').select('*')
    expect(mine.data).toHaveLength(1)
    expect(mine.data![0].employee_id).toBe(P.empA.employeeId)
    expect((await P.empA.client.from('pay_periods').select('id')).data).toHaveLength(1)
    expect((await P.sup.client.from('payslips').select('id')).data).toEqual([])
    expect((await P.hr.client.from('payslips').select('id')).data).toEqual([])

    const own = pdfPath(periodId, P.empA.employeeId, 0)
    const other = pdfPath(periodId, P.empB.employeeId, 0)
    expect((await P.empA.client.storage.from('staff-payroll').download(own)).error).toBeNull()
    expect((await P.empA.client.storage.from('staff-payroll').download(other)).error).not.toBeNull()
    expect((await P.hr.client.storage.from('staff-payroll').download(own)).error).not.toBeNull()
    expect((await P.sup.client.storage.from('staff-payroll').download(own)).error).not.toBeNull()
    expect((await P.empA.client.from('payslip_events').select('id')).data).toEqual([])
  })

  it('changing a published period needs a reason and keeps the old version in history', async () => {
    const changed = { p_period_id: periodId, p_file_name: 'nov-fix.xlsx', p_file_sha256: 'b'.repeat(64), p_dry_run: false,
      p_rows: [row(2, P.empA.code, { allowance: '700', total_income: '17200', net_pay: '15200' })] }
    const noReason = await P.pay.client.rpc('import_payslips', changed)
    expect(noReason.data.ok).toBe(false)
    const ok = await P.pay.client.rpc('import_payslips', { ...changed, p_reason: 'แก้เบี้ยเลี้ยงที่กรอกผิด' })
    expect(ok.data.ok).toBe(true)

    const slip = (await P.empA.client.from('payslips').select('*').single()).data!
    expect(slip).toMatchObject({ revision: 1, allowance: 700, net_pay: 15200, pdf_path: null })
    // The old PDF is no longer readable by the employee; the new one must be generated.
    expect((await P.empA.client.storage.from('staff-payroll').download(pdfPath(periodId, P.empA.employeeId, 0))).error).not.toBeNull()

    const ev = await P.pay.client.from('payslip_events').select('*').eq('payslip_id', slip.id).eq('action', 'revise').single()
    expect(ev.data.note).toBe('แก้เบี้ยเลี้ยงที่กรอกผิด')
    expect(ev.data.old_data.allowance).toBe(500)
    expect(ev.data.new_data.allowance).toBe(700)
    const actions = ((await P.pay.client.from('payslip_events').select('action').eq('period_id', periodId)).data ?? []).map((e) => e.action)
    expect(actions).toEqual(expect.arrayContaining(['create_period', 'import', 'pdf', 'publish', 'revise']))
  })

  it('slips, periods and history cannot be deleted, even with the service key', async () => {
    expect((await service.from('payslips').delete().eq('period_id', periodId)).error).not.toBeNull()
    expect((await service.from('pay_periods').delete().eq('id', periodId)).error).not.toBeNull()
    expect((await service.from('payslip_events').delete().eq('period_id', periodId)).error).not.toBeNull()
    const rm = await P.pay.client.storage.from('staff-payroll').remove([pdfPath(periodId, P.empB.employeeId, 0)])
    expect(rm.data ?? []).toEqual([])
  })
})
