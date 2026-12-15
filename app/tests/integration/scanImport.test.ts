// Scanner file import against a LOCAL Supabase stack (real auth, PostgREST, RLS). Never point this at production.
// Synthetic people and times only.
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, describe, expect, it } from 'vitest'
import { parseScannerWorkbook, REPORT_HEADER } from '../../src/lib/scanImport'

const url = process.env.SUPABASE_URL ?? ''
const anonKey = process.env.SUPABASE_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_SERVICE_KEY ?? ''
const run = 's' + Date.now().toString(36)
const PASSWORD = 'Test-password-123'
const opts = { db: { schema: 'staff' }, auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, serviceKey, opts)
const base = 91_000_000 + Math.floor(Math.random() * 7_000_000)   // stays below the 99000xxx codes of the SQL checks
const code = (n: number) => String(base + n)
const sha = (s: string) => Array.from(s.padEnd(64, '0').slice(0, 64)).map((c) => (c.charCodeAt(0) % 16).toString(16)).join('')

type Person = { code: string; client: SupabaseClient; employeeId: string }
const P: Record<string, Person> = {}

async function person(key: string, n: number, role: string, department: string) {
  const email = `${key}.${run}@test.local`
  const u = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  if (u.error) throw u.error
  const e = await service.from('employees').insert({ employee_code: code(n), full_name: `Test ${key}`, email, role, department: department + run }).select().single()
  if (e.error) throw e.error
  const client = createClient(url, anonKey, opts)
  const s = await client.auth.signInWithPassword({ email, password: PASSWORD })
  if (s.error) throw s.error
  await client.rpc('link_my_account')
  P[key] = { code: code(n), client, employeeId: e.data.id }
}

const day = (n: number) => `2026-10-${String(n).padStart(2, '0')}`
const sheet = (rows: unknown[][]) => [{ sheet: 'Sheet 1', data: [['รายงาน เข้าออก'], REPORT_HEADER, ...rows] as never }]
const line = (c: string, date: string, inT: string | null, outT: string | null, absent = false) =>
  [c, 'ทดสอบ', date, '08:30', '17:30', inT, outT, null, null, null, null, null, null, absent ? 'Y' : null, null]

function args(name: string, rows: unknown[][], dry: boolean) {
  const p = parseScannerWorkbook(sheet(rows), name)
  expect(p.errors).toEqual([])
  return { p_source_type: p.sourceType, p_file_name: name, p_file_sha256: sha(run + name), p_file_size: 100, p_rows: p.rows,
    p_data_date: null, p_date_from: p.dateFrom, p_date_to: p.dateTo, p_file_meta: {}, p_warnings: p.warnings, p_sheet_counts: p.sheetCounts, p_dry_run: dry }
}

describe.skipIf(!url || !serviceKey)('scanner file import', () => {
  beforeAll(async () => {
    await person('shr', 1, 'hr', 'office')
    await person('semp', 2, 'employee', 'line')
    await person('soth', 3, 'employee', 'other')
    await person('ssup', 4, 'supervisor', 'line')
  }, 60_000)

  it('only HR may import; nobody writes the tables directly', async () => {
    const r = await P.semp.client.rpc('import_scan_file', args('a.xlsx', [line(P.semp.code, day(1), '08:00', '17:31')], true))
    expect(r.error?.code).toBe('42501')
    const ins = await P.shr.client.from('scan_import_batches').insert({ source_type: 'daily_summary', file_name: 'x', file_sha256: sha('x'), file_size: 1,
      data_date: day(1), date_from: day(1), date_to: day(1) })
    expect(ins.error).not.toBeNull()
  })

  it('previews without saving, then imports; scanner absent flag is not an absence', async () => {
    const rows = [line(P.semp.code, day(1), '08:00', '17:31'), line(P.soth.code, day(1), null, null, true), line(P.semp.code, day(2), '08:05', null)]
    const dry = await P.shr.client.rpc('import_scan_file', args('b.xlsx', rows, true))
    expect(dry.error).toBeNull()
    expect(dry.data).toMatchObject({ ok: true, dry_run: true, summary: { active: 3, scanner_absent_flags: 1, in_without_out: 1 } })
    expect((await P.shr.client.from('scan_import_rows').select('id').eq('scanner_code', P.semp.code)).data).toEqual([])

    const real = await P.shr.client.rpc('import_scan_file', args('b.xlsx', rows, false))
    expect(real.data).toMatchObject({ ok: true, dry_run: false, summary: { active: 3 } })
    const again = await P.shr.client.rpc('import_scan_file', args('b.xlsx', rows, false))
    expect(again.data.ok).toBe(false)
    expect(again.data.errors[0].message).toContain('นำเข้าแล้ว')
    const ds = await service.from('day_statuses').select('id').in('employee_id', [P.semp.employeeId, P.soth.employeeId])
    expect(ds.data).toEqual([])
  })

  it('a later report of the same day becomes a conflict; HR decides', async () => {
    const r = await P.shr.client.rpc('import_scan_file', args('c.xlsx', [line(P.semp.code, day(2), '08:05', '17:40')], false))
    expect(r.data.summary).toMatchObject({ active: 0, pending_conflict: 1 })
    const c = await P.shr.client.from('scan_import_conflicts')
      .select('id, kind, differences, existing:existing_id(scanner_code)').eq('status', 'pending')
    const mine = (c.data ?? []).filter((x) => (x.existing as unknown as { scanner_code: string }).scanner_code === P.semp.code)
    expect(mine).toHaveLength(1)
    expect(mine[0].kind).toBe('progression')
    const ok = await P.shr.client.rpc('resolve_scan_conflict', { p_conflict_id: mine[0].id, p_accept_new: true, p_note: 'รายงานเย็น' })
    expect(ok.error).toBeNull()
    const active = await P.shr.client.from('scan_import_rows').select('out_time').eq('scanner_code', P.semp.code).eq('data_date', day(2)).eq('state', 'active').single()
    expect(active.data?.out_time).toBe('17:40:00')
  })

  it('same file again is refused; after HR picks an updated row, an earlier copy comes back to HR instead of being replaced', async () => {
    const first = [line(P.soth.code, day(5), '08:00', null)]
    expect((await P.shr.client.rpc('import_scan_file', args('d1.xlsx', first, false))).data.summary).toMatchObject({ active: 1 })
    expect((await P.shr.client.rpc('import_scan_file', args('d1.xlsx', first, false))).data.ok).toBe(false)
    expect((await P.shr.client.rpc('import_scan_file', args('d2-resaved.xlsx', first, false))).data.summary).toMatchObject({ duplicate: 1 })
    expect((await P.shr.client.rpc('import_scan_file', args('d3-updated.xlsx', [line(P.soth.code, day(5), '08:00', '17:50')], false))).data.summary)
      .toMatchObject({ pending_conflict: 1 })
    const pending = async () => ((await P.shr.client.from('scan_import_conflicts')
      .select('id, origin, kind, incoming:incoming_id(scanner_code, data_date, batch:batch_id(file_name))').eq('status', 'pending')).data ?? [])
      .filter((c) => { const i = c.incoming as unknown as { scanner_code: string; data_date: string }; return i.scanner_code === P.soth.code && i.data_date === day(5) })
    const [c1] = await pending()
    expect(c1.origin).toBe('import')
    expect((await P.shr.client.rpc('resolve_scan_conflict', { p_conflict_id: c1.id, p_accept_new: true, p_note: 'รายงานเย็น' })).error).toBeNull()
    const again = await pending()
    expect(again).toHaveLength(1)
    expect(again[0]).toMatchObject({ origin: 'recheck', kind: 'contradiction' })
    expect((again[0].incoming as unknown as { batch: { file_name: string } }).batch.file_name).toBe('d2-resaved.xlsx')
    const rows = await P.shr.client.from('scan_import_rows').select('state, batch:batch_id(file_name)').eq('scanner_code', P.soth.code).eq('data_date', day(5))
    const states = Object.fromEntries((rows.data ?? []).map((r) => [(r.batch as unknown as { file_name: string }).file_name, r.state]))
    expect(states).toEqual({ 'd1.xlsx': 'superseded', 'd2-resaved.xlsx': 'pending_conflict', 'd3-updated.xlsx': 'active' })
    expect((await P.shr.client.rpc('resolve_scan_conflict', { p_conflict_id: again[0].id, p_accept_new: false, p_note: 'ยืนยันรายงานเย็น' })).error).toBeNull()
    expect(await pending()).toEqual([])
  })

  it('employees see only their own rows, a supervisor only their department', async () => {
    const own = await P.semp.client.from('scan_import_rows').select('scanner_code').in('scanner_code', [P.semp.code, P.soth.code])
    expect(new Set((own.data ?? []).map((r) => r.scanner_code))).toEqual(new Set([P.semp.code]))
    expect((await P.semp.client.from('scan_import_batches').select('id')).data).toEqual([])
    const sup = await P.ssup.client.from('scan_import_rows').select('scanner_code').in('scanner_code', [P.semp.code, P.soth.code])
    expect(new Set((sup.data ?? []).map((r) => r.scanner_code))).toEqual(new Set([P.semp.code]))
  })

  it('cancelling a batch brings back what it replaced', async () => {
    const b = await P.shr.client.from('scan_import_batches').select('id').eq('file_name', 'c.xlsx').eq('file_sha256', sha(run + 'c.xlsx')).single()
    const r = await P.shr.client.rpc('cancel_scan_batch', { p_batch_id: b.data!.id, p_reason: 'ทดสอบยกเลิก' })
    expect(r.error).toBeNull()
    const active = await P.shr.client.from('scan_import_rows').select('out_time').eq('scanner_code', P.semp.code).eq('data_date', day(2)).eq('state', 'active').single()
    expect(active.data?.out_time).toBeNull()
  })
})
