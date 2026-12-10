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

type Draft = { id: string; employee_id: string; version_id: string; content_hash: string; net_pay: number; pdf_path: string | null }
const BUCKET = 'staff-payroll'
let nonce = 0
const pdfFor = (d: Draft) => new TextEncoder().encode(`%PDF-1.4\n%version=${d.version_id} net=${Number(d.net_pay).toFixed(2)}\n`)
const draftPath = (periodId: string, d: Draft) => `slips/${periodId}/${d.employee_id}/${d.version_id}-${run}n${nonce++}.pdf`

async function drafts(c: SupabaseClient, periodId: string): Promise<Draft[]> {
  const r = await c.from('payslip_drafts').select('*').eq('period_id', periodId)
  if (r.error) throw r.error
  return r.data as Draft[]
}

/** What the payroll page does: render + upload a PDF per draft version, attach it, then publish those versions. */
async function renderAndAttach(c: SupabaseClient, periodId: string, list: Draft[]) {
  for (const d of list) {
    const path = draftPath(periodId, d)
    const up = await c.storage.from(BUCKET).upload(path, pdfFor(d), { contentType: 'application/pdf' })
    if (up.error) throw up.error
    const at = await c.rpc('attach_draft_pdf', { p_draft_id: d.id, p_version_id: d.version_id, p_content_hash: d.content_hash, p_path: path })
    if (at.error) return at
  }
  return { error: null }
}
async function publishAll(c: SupabaseClient, periodId: string) {
  const list = await drafts(c, periodId)
  const at = await renderAndAttach(c, periodId, list)
  if (at.error) return at
  return c.rpc('publish_pay_period', { p_period_id: periodId, p_expected_versions: list.map((d) => d.version_id) })
}
async function pdfText(c: SupabaseClient, path: string) {
  const r = await c.storage.from(BUCKET).download(path)
  return r.error ? null : await r.data.text()
}

describe.skipIf(!url || !serviceKey)('payslips', () => {
  let periodId = ''
  let firstPdfA = ''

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

  it('a payroll-only employee gets the minimal employee list, but no register edits or attendance', async () => {
    const list = await P.pay.client.rpc('payroll_employees')
    expect(list.error).toBeNull()
    const a = (list.data as Record<string, unknown>[]).find((e) => e.employee_code === P.empA.code)
    expect(a).toEqual({ id: P.empA.employeeId, employee_code: P.empA.code, full_name: 'Test empA', department: 'A', active: true })
    // Still only their own row in the register, no edits of others, no attendance of others.
    expect((await P.pay.client.from('employees').select('id')).data).toEqual([{ id: P.pay.employeeId }])
    const edit = await P.pay.client.from('employees').update({ full_name: 'hacked' }).eq('id', P.empA.employeeId).select()
    expect(edit.data ?? []).toEqual([])
    expect((await service.from('employees').select('full_name').eq('id', P.empA.employeeId).single()).data!.full_name).toBe('Test empA')
    expect((await P.pay.client.from('attendance_logs').select('id').eq('employee_id', P.empA.employeeId)).data).toEqual([])
    // Without the payroll permission the directory is refused.
    for (const k of ['hr', 'sup', 'empA']) {
      expect((await P[k].client.rpc('payroll_employees')).error?.code).toBe('42501')
    }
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
    expect(await drafts(P.pay.client, periodId)).toEqual([])
  })

  it('dry run, then import into drafts; only payroll users can import', async () => {
    const args = { p_period_id: periodId, p_file_name: 'nov.xlsx', p_file_sha256: SHA,
      p_rows: [row(2, P.empA.code, { full_name: 'ชื่อผิด' }), row(3, P.empB.code, { base_pay: '9000', total_income: '11000', net_pay: '9000' })] }
    expect((await P.hr.client.rpc('import_payslips', args)).error).not.toBeNull()
    const dry = await P.pay.client.rpc('import_payslips', args)
    expect(dry.data.ok).toBe(true)
    expect(dry.data.summary).toMatchObject({ rows: 2, total_income: 28000, total_deduction: 4000, net_pay: 24000 })
    expect((dry.data.warnings as { message: string }[]).some((w) => w.message.includes('ไม่ตรงกับทะเบียน'))).toBe(true)
    expect(await drafts(P.pay.client, periodId)).toEqual([])

    const real = await P.pay.client.rpc('import_payslips', { ...args, p_dry_run: false })
    expect(real.data.ok).toBe(true)
    const list = await drafts(P.pay.client, periodId)
    expect(list).toHaveLength(2)
    expect(list.find((s) => s.employee_id === P.empA.employeeId)).toMatchObject({ base_pay: 15000, total_income: 17000, net_pay: 15000, other_deduction_note: 'ค่าขนม', pdf_path: null })
    expect(list.every((d) => /^[0-9a-f]{64}$/.test(d.content_hash))).toBe(true)
    // Importing the same data again keeps the version (and so a PDF already made for it).
    const again = await P.pay.client.rpc('import_payslips', { ...args, p_dry_run: false })
    expect(again.data.summary.changed).toBe(0)
    expect((await drafts(P.pay.client, periodId)).map((d) => d.version_id).sort()).toEqual(list.map((d) => d.version_id).sort())
    expect((await P.pay.client.from('payslips').select('id').eq('period_id', periodId)).data).toEqual([])
  })

  it('nobody but payroll sees drafts or unpublished periods', async () => {
    for (const k of ['empA', 'hr', 'sup']) {
      expect((await P[k].client.from('payslip_drafts').select('id')).data).toEqual([])
      expect((await P[k].client.from('payslips').select('id')).data).toEqual([])
      expect((await P[k].client.from('pay_periods').select('id').eq('id', periodId)).data).toEqual([])
    }
  })

  it('a PDF is accepted only for the current version; publishing needs one per slip', async () => {
    const noPdf = await P.pay.client.rpc('publish_pay_period', { p_period_id: periodId })
    expect(noPdf.error?.message).toMatch(/ยังไม่มี PDF/)
    const [d] = (await drafts(P.pay.client, periodId)).filter((x) => x.employee_id === P.empA.employeeId)
    const path = draftPath(periodId, d)
    expect((await P.hr.client.storage.from(BUCKET).upload(path, pdfFor(d), { contentType: 'application/pdf' })).error).not.toBeNull()
    expect((await P.pay.client.storage.from(BUCKET).upload(path, pdfFor(d), { contentType: 'application/pdf' })).error).toBeNull()
    // Wrong version id, wrong hash, or a path that is not this version's: refused.
    const other = crypto.randomUUID()
    expect((await P.pay.client.rpc('attach_draft_pdf', { p_draft_id: d.id, p_version_id: other, p_content_hash: d.content_hash, p_path: path })).error?.code).toBe('40001')
    expect((await P.pay.client.rpc('attach_draft_pdf', { p_draft_id: d.id, p_version_id: d.version_id, p_content_hash: 'f'.repeat(64), p_path: path })).error?.code).toBe('40001')
    const foreign = `slips/${periodId}/${d.employee_id}/${other}-${run}x1.pdf`
    await P.pay.client.storage.from(BUCKET).upload(foreign, pdfFor(d), { contentType: 'application/pdf' })
    expect((await P.pay.client.rpc('attach_draft_pdf', { p_draft_id: d.id, p_version_id: d.version_id, p_content_hash: d.content_hash, p_path: foreign })).error).not.toBeNull()
    expect((await P.hr.client.rpc('attach_draft_pdf', { p_draft_id: d.id, p_version_id: d.version_id, p_content_hash: d.content_hash, p_path: path })).error?.code).toBe('42501')

    const pub = await publishAll(P.pay.client, periodId)
    expect(pub.error).toBeNull()
    expect((pub as { data: { status: string } }).data.status).toBe('published')
    expect(await drafts(P.pay.client, periodId)).toEqual([])

    const mine = await P.empA.client.from('payslips').select('*')
    expect(mine.data).toHaveLength(1)
    expect(mine.data![0]).toMatchObject({ employee_id: P.empA.employeeId, revision: 0, net_pay: 15000 })
    expect(mine.data![0].pdf_path).toContain(mine.data![0].version_id)
    firstPdfA = mine.data![0].pdf_path
    expect((await P.empA.client.from('pay_periods').select('id')).data).toHaveLength(1)
    expect((await P.sup.client.from('payslips').select('id')).data).toEqual([])
    expect((await P.hr.client.from('payslips').select('id')).data).toEqual([])

    const otherPdf = (await P.pay.client.from('payslips').select('pdf_path').eq('employee_id', P.empB.employeeId).single()).data!.pdf_path
    expect(await pdfText(P.empA.client, firstPdfA)).toContain('net=15000.00')
    expect(await pdfText(P.empA.client, otherPdf)).toBeNull()
    expect(await pdfText(P.hr.client, firstPdfA)).toBeNull()
    expect(await pdfText(P.sup.client, firstPdfA)).toBeNull()
    expect((await P.empA.client.from('payslip_events').select('id')).data).toEqual([])
  })

  it('a revision stays a draft: the employee keeps seeing the published slip until publish', async () => {
    const fix = (allowance: string, total: string, net: string) => ({ p_period_id: periodId, p_file_name: 'nov-fix.xlsx',
      p_file_sha256: 'b'.repeat(64), p_dry_run: false, p_rows: [row(2, P.empA.code, { allowance, total_income: total, net_pay: net })] })
    const noReason = await P.pay.client.rpc('import_payslips', fix('700', '17200', '15200'))
    expect(noReason.data.ok).toBe(false)
    const ok = await P.pay.client.rpc('import_payslips', { ...fix('700', '17200', '15200'), p_reason: 'แก้เบี้ยเลี้ยงที่กรอกผิด' })
    expect(ok.data.ok).toBe(true)

    // Employee: still the old numbers and the old PDF.
    const before = (await P.empA.client.from('payslips').select('*').single()).data!
    expect(before).toMatchObject({ revision: 0, allowance: 500, net_pay: 15000, pdf_path: firstPdfA })
    expect(await pdfText(P.empA.client, firstPdfA)).toContain('net=15000.00')

    // Payroll makes a PDF for this draft, then the data changes again (another import): that PDF is now stale.
    const [v1] = await drafts(P.pay.client, periodId)
    expect(v1).toMatchObject({ net_pay: 15200, pdf_path: null })
    const v1Path = draftPath(periodId, v1)
    await P.pay.client.storage.from(BUCKET).upload(v1Path, pdfFor(v1), { contentType: 'application/pdf' })
    expect((await P.pay.client.rpc('attach_draft_pdf', { p_draft_id: v1.id, p_version_id: v1.version_id, p_content_hash: v1.content_hash, p_path: v1Path })).error).toBeNull()
    const again = await P.pay.client.rpc('import_payslips', { ...fix('900', '17400', '15400'), p_reason: 'แก้เบี้ยเลี้ยงอีกครั้ง' })
    expect(again.data.ok).toBe(true)
    const [v2] = await drafts(P.pay.client, periodId)
    expect(v2.version_id).not.toBe(v1.version_id)
    expect(v2.pdf_path).toBeNull()
    // The old version's PDF cannot be attached to the new version, and publishing the old set is refused.
    expect((await P.pay.client.rpc('attach_draft_pdf', { p_draft_id: v2.id, p_version_id: v1.version_id, p_content_hash: v1.content_hash, p_path: v1Path })).error?.code).toBe('40001')
    expect((await P.pay.client.rpc('attach_draft_pdf', { p_draft_id: v2.id, p_version_id: v2.version_id, p_content_hash: v2.content_hash, p_path: v1Path })).error).not.toBeNull()

    // Publishing fails (no PDF of the current version): the published slip is untouched.
    expect((await P.pay.client.rpc('publish_pay_period', { p_period_id: periodId, p_expected_versions: [v1.version_id] })).error).not.toBeNull()
    expect((await P.pay.client.rpc('publish_pay_period', { p_period_id: periodId })).error).not.toBeNull()
    expect((await P.empA.client.from('payslips').select('*').single()).data).toMatchObject({ revision: 0, net_pay: 15000, pdf_path: firstPdfA })

    // Publishing with an outdated version list is refused even when every PDF is in place.
    expect((await renderAndAttach(P.pay.client, periodId, [v2])).error).toBeNull()
    expect((await P.pay.client.rpc('publish_pay_period', { p_period_id: periodId, p_expected_versions: [v1.version_id] })).error?.code).toBe('40001')
    expect((await P.empA.client.from('payslips').select('net_pay').single()).data!.net_pay).toBe(15000)

    const pub = await P.pay.client.rpc('publish_pay_period', { p_period_id: periodId, p_expected_versions: [v2.version_id] })
    expect(pub.error).toBeNull()
    const after = (await P.empA.client.from('payslips').select('*').single()).data!
    expect(after).toMatchObject({ revision: 1, allowance: 900, net_pay: 15400, version_id: v2.version_id })
    expect(await pdfText(P.empA.client, after.pdf_path)).toContain('net=15400.00')
    expect(await pdfText(P.empA.client, firstPdfA)).toBeNull()       // old PDF: payroll only now
    expect(await pdfText(P.pay.client, firstPdfA)).toContain('net=15000.00')
    // empB was not in the fix file and is unchanged.
    expect((await P.empB.client.from('payslips').select('revision, net_pay').single()).data).toEqual({ revision: 0, net_pay: 9000 })

    const ev = (await P.pay.client.from('payslip_events').select('*').eq('period_id', periodId).eq('employee_id', P.empA.employeeId).eq('action', 'publish_slip').order('id')).data!
    expect(ev).toHaveLength(2)
    expect(ev[1]).toMatchObject({ note: 'แก้เบี้ยเลี้ยงอีกครั้ง', actor: P.pay.employeeId, version_id: v2.version_id })
    expect(ev[1].old_data).toMatchObject({ allowance: 500, revision: 0, pdf_path: firstPdfA })
    expect(ev[1].new_data).toMatchObject({ allowance: 900, revision: 1 })
    const actions = ((await P.pay.client.from('payslip_events').select('action').eq('period_id', periodId)).data ?? []).map((e) => e.action)
    expect(actions).toEqual(expect.arrayContaining(['create_period', 'draft', 'draft_pdf', 'publish_slip', 'publish']))
  })

  it('import, PDF and publish racing from several tabs never pair a PDF with other numbers', async () => {
    for (let round = 0; round < 4; round++) {
      const net = 15500 + round * 100
      const imp = P.pay.client.rpc('import_payslips', { p_period_id: periodId, p_file_name: `race${round}.csv`,
        p_file_sha256: 'c'.repeat(64), p_dry_run: false, p_reason: `แก้รอบ ${round}`,
        p_rows: [row(2, P.empA.code, { allowance: String(net - 14500), total_income: String(net + 2000), net_pay: String(net) })] })
      const other = (async () => { await publishAll(P.pay.client, periodId) })()
      await Promise.all([imp, other, publishAll(P.pay.client, periodId)])
    }
    // Whatever won, the published slip's PDF is the one made for its own numbers and version.
    const s = (await P.empA.client.from('payslips').select('*').single()).data!
    expect(s.pdf_path).toContain(`/${s.version_id}-`)
    expect(await pdfText(P.empA.client, s.pdf_path)).toContain(`version=${s.version_id} net=${Number(s.net_pay).toFixed(2)}`)
    for (const d of await drafts(P.pay.client, periodId)) {
      if (d.pdf_path) {
        expect(d.pdf_path).toContain(`/${d.version_id}-`)
        expect(await pdfText(P.pay.client, d.pdf_path)).toContain(`net=${Number(d.net_pay).toFixed(2)}`)
      }
    }
  })

  it('a published PDF cannot be overwritten or removed', async () => {
    const s = (await P.empA.client.from('payslips').select('pdf_path').single()).data!
    const fake = new TextEncoder().encode('%PDF-1.4\n%net=99999.00\n')
    expect((await P.pay.client.storage.from(BUCKET).upload(s.pdf_path, fake, { contentType: 'application/pdf', upsert: true })).error).not.toBeNull()
    expect((await P.pay.client.storage.from(BUCKET).upload(s.pdf_path, fake, { contentType: 'application/pdf' })).error).not.toBeNull()
    expect((await P.pay.client.storage.from(BUCKET).update(s.pdf_path, fake, { contentType: 'application/pdf' })).error).not.toBeNull()
    expect(await pdfText(P.empA.client, s.pdf_path)).not.toContain('99999')
    // Only imports/ and versioned slips/ paths may be created at all.
    expect((await P.pay.client.storage.from(BUCKET).upload(`slips/${periodId}/${P.empA.employeeId}/r9.pdf`, fake, { contentType: 'application/pdf' })).error).not.toBeNull()
  })

  it('slips, periods and history cannot be deleted, even with the service key', async () => {
    expect((await service.from('payslips').delete().eq('period_id', periodId)).error).not.toBeNull()
    expect((await service.from('pay_periods').delete().eq('id', periodId)).error).not.toBeNull()
    expect((await service.from('payslip_events').delete().eq('period_id', periodId)).error).not.toBeNull()
    const path = (await P.pay.client.from('payslips').select('pdf_path').eq('employee_id', P.empB.employeeId).single()).data!.pdf_path
    const rm = await P.pay.client.storage.from(BUCKET).remove([path])
    expect(rm.data ?? []).toEqual([])
    expect(await pdfText(P.pay.client, path)).not.toBeNull()
  })
})
