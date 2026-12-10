// Runs against a LOCAL Supabase stack (`npx supabase start` in the repo root).
// Exercises the real auth, PostgREST, storage and RLS, not mocks.
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_ANON_KEY=... SUPABASE_SERVICE_KEY=... npm run test:integration
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, describe, expect, it } from 'vitest'

const url = process.env.SUPABASE_URL ?? ''
const anonKey = process.env.SUPABASE_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_SERVICE_KEY ?? ''
const run = Date.now().toString(36)
const PASSWORD = 'Test-password-123'
const SITE = { lat: 13.7563, lng: 100.5018 }
// ~1.1 km north of the site
const FAR = { lat: 13.7663, lng: 100.5018 }
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9])

const opts = { db: { schema: 'staff' }, auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, serviceKey, opts)
const anon = createClient(url, anonKey, opts)

type Person = { email: string; userId: string; client: SupabaseClient; employeeId?: string }
const people: Record<string, Person> = {}

async function makeUser(key: string) {
  const email = `${key}.${run}@test.local`
  const { data, error } = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  if (error) throw error
  const client = createClient(url, anonKey, opts)
  const { error: e2 } = await client.auth.signInWithPassword({ email, password: PASSWORD })
  if (e2) throw e2
  people[key] = { email, userId: data.user.id, client }
}

async function addEmployee(key: string, role: string, department: string | null) {
  const { data, error } = await service
    .from('employees')
    .insert({ employee_code: `${key}-${run}`, full_name: `Test ${key}`, email: people[key].email, role, department })
    .select()
    .single()
  if (error) throw error
  people[key].employeeId = data.id
}

let selfieCount = 0
async function upload(p: Person, folder = p.userId) {
  const path = `${folder}/2026-12-10/${run}-${selfieCount++}.jpg`
  const { error } = await p.client.storage.from('staff-selfies').upload(path, JPEG, { contentType: 'image/jpeg' })
  return { path, error }
}

async function clock(p: Person, kind: 'in' | 'out', at = SITE, accuracy = 20, selfiePath?: string) {
  const path = selfiePath ?? (await upload(p)).path
  return p.client.rpc('clock_in_out', {
    p_kind: kind, p_latitude: at.lat, p_longitude: at.lng, p_accuracy_m: accuracy, p_selfie_path: path,
  })
}

describe.skipIf(!url || !serviceKey)('phase 1 attendance against local Supabase', () => {
  beforeAll(async () => {
    for (const k of ['admin', 'hr', 'empA', 'empA2', 'supA', 'empB', 'outsider']) await makeUser(k)
    await addEmployee('admin', 'admin', null)
    await addEmployee('hr', 'hr', null)
    await addEmployee('empA', 'employee', 'A')
    await addEmployee('empA2', 'employee', 'A')
    await addEmployee('supA', 'supervisor', 'A')
    await addEmployee('empB', 'employee', 'B')
    const { error } = await service.from('work_sites').insert({ name: `Site ${run}`, latitude: SITE.lat, longitude: SITE.lng, radius_m: 150 })
    if (error) throw error
    // Other test runs may have left sites behind; keep only this run's site active.
    await service.from('work_sites').update({ active: false }).neq('name', `Site ${run}`)
  }, 60_000)

  it('links a login to its employee row by confirmed e-mail; strangers get nothing', async () => {
    for (const k of ['admin', 'hr', 'empA', 'empA2', 'supA', 'empB']) {
      const { data, error } = await people[k].client.rpc('link_my_account')
      expect(error).toBeNull()
      expect(data.id).toBe(people[k].employeeId)
    }
    const { data } = await people.outsider.client.rpc('link_my_account')
    expect(data?.id ?? null).toBeNull()
    const emp = await people.outsider.client.from('employees').select('id')
    expect(emp.data).toEqual([])
    const sites = await people.outsider.client.from('work_sites').select('id')
    expect(sites.data).toEqual([])
  })

  it('anonymous visitors cannot read the staff schema', async () => {
    const { data, error } = await anon.from('employees').select('id')
    expect(data ?? []).toEqual([])
    expect(error).not.toBeNull()
  })

  it('selfies go only into the uploader own folder, and only for employees', async () => {
    expect((await upload(people.empA)).error).toBeNull()
    expect((await upload(people.empA, people.empB.userId)).error).not.toBeNull()
    expect((await upload(people.outsider)).error).not.toBeNull()
  })

  it('accepts a clock-in inside the area and rejects outside / imprecise / duplicate', async () => {
    const ok = await clock(people.empA, 'in')
    expect(ok.error).toBeNull()
    expect(ok.data.status).toBe('accepted')
    expect(ok.data.distance_m).toBe(0)

    const far = await clock(people.empA, 'out', FAR)
    expect(far.data.status).toBe('rejected')
    expect(far.data.reject_reason).toBe('outside_area')
    expect(far.data.distance_m).toBeGreaterThan(1000)

    const fuzzy = await clock(people.empA, 'out', SITE, 500)
    expect(fuzzy.data.reject_reason).toBe('low_accuracy')

    const dup = await clock(people.empA, 'in')
    expect(dup.data.reject_reason).toBe('duplicate')

    const out = await clock(people.empA, 'out')
    expect(out.data.status).toBe('accepted')
  })

  it('requires a fresh selfie uploaded by the same user, used once', async () => {
    const missing = await clock(people.empA2, 'in', SITE, 20, `${people.empA2.userId}/2026-12-10/nope.jpg`)
    expect(missing.error?.message).toMatch(/selfie/)

    const { path } = await upload(people.empA)
    const stolen = await clock(people.empA2, 'in', SITE, 20, path)
    expect(stolen.error?.message).toMatch(/selfie/)

    const own = await upload(people.empA2)
    expect((await clock(people.empA2, 'in', SITE, 20, own.path)).data.status).toBe('accepted')
    const reuse = await clock(people.empA2, 'out', SITE, 20, own.path)
    expect(reuse.error?.message).toMatch(/already used/)
  })

  it('employees cannot write attendance rows directly', async () => {
    const ins = await people.empA.client.from('attendance_logs').insert({
      employee_id: people.empA.employeeId, kind: 'in', status: 'accepted', work_date: '2026-12-10',
      latitude: 0, longitude: 0, accuracy_m: 1, selfie_path: 'x',
    })
    expect(ins.error).not.toBeNull()
    const upd = await people.empA.client.from('attendance_logs').update({ distance_m: 0 }).eq('employee_id', people.empA.employeeId!).select()
    expect(upd.data ?? []).toEqual([])
  })

  it('who sees whose attendance and selfies', async () => {
    const empAId = people.empA.employeeId!
    const seen = async (k: string) =>
      ((await people[k].client.from('attendance_logs').select('id').eq('employee_id', empAId)).data ?? []).length
    expect(await seen('empA')).toBe(5)
    expect(await seen('supA')).toBe(5)
    expect(await seen('hr')).toBe(5)
    expect(await seen('empA2')).toBe(0)
    expect(await seen('empB')).toBe(0)

    const { data } = await people.empA.client.from('attendance_logs').select('selfie_path').eq('employee_id', empAId).limit(1).single()
    const dl = async (k: string) => (await people[k].client.storage.from('staff-selfies').download(data!.selfie_path)).error
    expect(await dl('empA')).toBeNull()
    expect(await dl('supA')).toBeNull()
    expect(await dl('hr')).toBeNull()
    expect(await dl('empB')).not.toBeNull()
    expect(await dl('outsider')).not.toBeNull()
    expect((await anon.storage.from('staff-selfies').download(data!.selfie_path)).error).not.toBeNull()
  })

  it('only HR voids, with a reason, and rows are never deleted', async () => {
    const { data: row } = await people.empA.client.from('attendance_logs').select('id').eq('status', 'accepted').limit(1).single()
    expect((await people.empA.client.rpc('void_attendance', { p_id: row!.id, p_reason: 'ผิด' })).error).not.toBeNull()
    expect((await people.supA.client.rpc('void_attendance', { p_id: row!.id, p_reason: 'บันทึกผิดคน' })).error).not.toBeNull()
    const v = await people.hr.client.rpc('void_attendance', { p_id: row!.id, p_reason: 'บันทึกผิดคน' })
    expect(v.error).toBeNull()
    expect(v.data.void_reason).toBe('บันทึกผิดคน')
    const del = await service.from('attendance_logs').delete().eq('id', row!.id)
    expect(del.error).not.toBeNull()
  })

  it('HR manages employees and sites but only admin hands out HR/admin roles', async () => {
    const newEmp = await people.hr.client.from('employees')
      .insert({ employee_code: `new-${run}`, full_name: 'พนักงานใหม่', role: 'employee' }).select().single()
    expect(newEmp.error).toBeNull()
    const promote = await people.hr.client.from('employees').update({ role: 'supervisor' }).eq('id', newEmp.data.id).select().single()
    expect(promote.error).toBeNull()
    const toHr = await people.hr.client.from('employees').update({ role: 'hr' }).eq('id', newEmp.data.id)
    expect(toHr.error).not.toBeNull()
    const steal = await people.hr.client.from('employees').update({ user_id: people.hr.userId }).eq('id', newEmp.data.id)
    expect(steal.error).not.toBeNull()
    const byAdmin = await people.admin.client.from('employees').update({ role: 'hr' }).eq('id', newEmp.data.id).select().single()
    expect(byAdmin.error).toBeNull()
    const editHr = await people.hr.client.from('employees').update({ department: 'X' }).eq('id', newEmp.data.id).select()
    expect(editHr.error).not.toBeNull()

    expect((await people.empA.client.from('employees').update({ role: 'admin' }).eq('id', people.empA.employeeId!).select()).data ?? []).toEqual([])
    expect((await people.empA.client.from('work_sites').insert({ name: 'x', latitude: 1, longitude: 1 })).error).not.toBeNull()
    expect((await people.hr.client.from('work_sites').insert({ name: `HR site ${run}`, latitude: 1, longitude: 1, active: false })).error).toBeNull()
  })

  it('keeps an append-only audit trail readable by HR only', async () => {
    const hr = await people.hr.client.from('audit_log').select('id, table_name, action').eq('row_id', people.empA.employeeId!)
    expect((hr.data ?? []).length).toBeGreaterThan(0)
    const emp = await people.empA.client.from('audit_log').select('id')
    expect(emp.data).toEqual([])
    const del = await service.from('audit_log').delete().gt('id', 0)
    expect(del.error).not.toBeNull()
  })

  it('settings: everyone reads, only admin edits; timezone fixed to Asia/Bangkok', async () => {
    const r = await people.empA.client.from('settings').select('*').single()
    expect(r.data.timezone).toBe('Asia/Bangkok')
    expect(r.data.work_start_time).toBe('08:30:00')
    expect(r.data.selfie_retention_days).toBe(20)
    const byHr = await people.hr.client.from('settings').update({ selfie_retention_days: 30 }).eq('id', r.data.id).select()
    expect(byHr.data ?? []).toEqual([])
    const tz = await people.admin.client.from('settings').update({ timezone: 'UTC' }).eq('id', r.data.id)
    expect(tz.error).not.toBeNull()
    const ok = await people.admin.client.from('settings').update({ work_start_time: '08:30:00' }).eq('id', r.data.id).select().single()
    expect(ok.error).toBeNull()
    expect(ok.data.updated_by).toBe(people.admin.employeeId)
  })

  it('marks lateness at clock-in against the start time in force, to the second', async () => {
    const { data: st } = await service.from('settings').select('id').single()
    await service.from('settings').update({ work_start_time: '23:59:59' }).eq('id', st!.id)
    const onTime = await clock(people.empB, 'in')
    expect(onTime.data.late_seconds).toBe(0)
    expect(onTime.data.work_start_time).toBe('23:59:59')
    await service.from('settings').update({ work_start_time: '00:00:00' }).eq('id', st!.id)
    const late = await clock(people.supA, 'in')
    expect(late.data.late_seconds).toBeGreaterThan(0)
    const out = await clock(people.empB, 'out')
    expect(out.data.late_seconds).toBeNull()
    const far = await clock(people.admin, 'in', FAR)
    expect(far.data.late_seconds).toBeNull()
    await service.from('settings').update({ work_start_time: '08:30:00' }).eq('id', st!.id)
  })

  it('deletes only expired selfies, records the run, and marks the attendance rows', async () => {
    const { path: oldPath } = await upload(people.empA2)
    const ins = await service.from('attendance_logs').insert({
      employee_id: people.empA2.employeeId, kind: 'in', status: 'accepted', work_date: '2026-01-05',
      latitude: SITE.lat, longitude: SITE.lng, accuracy_m: 10, selfie_path: oldPath,
    }).select().single()
    expect(ins.error).toBeNull()

    // Retention unset: nothing is due, and a purge attempt is recorded as a failed run.
    const { data: st } = await service.from('settings').select('id').single()
    expect((await people.admin.client.from('settings').update({ selfie_retention_days: null }).eq('id', st!.id)).error).toBeNull()
    expect((await people.hr.client.rpc('selfies_due')).data).toEqual([])
    const unset = await people.hr.client.rpc('record_selfie_purge', { p_paths: [] })
    expect(unset.data.error).toMatch(/not set/)

    expect((await people.admin.client.from('settings').update({ selfie_retention_days: 30 }).eq('id', st!.id)).error).toBeNull()

    expect((await people.empA2.client.rpc('selfies_due')).error).not.toBeNull()
    const due = await people.hr.client.rpc('selfies_due')
    const duePaths = (due.data as { path: string }[]).map((d) => d.path)
    expect(duePaths).toEqual([oldPath])

    // A recent selfie cannot be removed even by HR.
    const { data: recent } = await people.empA.client.from('attendance_logs').select('selfie_path').limit(1).single()
    await people.hr.client.storage.from('staff-selfies').remove([recent!.selfie_path])
    expect((await people.empA.client.storage.from('staff-selfies').download(recent!.selfie_path)).error).toBeNull()
    // Employees cannot delete their own expired selfie either.
    await people.empA2.client.storage.from('staff-selfies').remove([oldPath])
    expect((await people.empA2.client.storage.from('staff-selfies').download(oldPath)).error).toBeNull()

    const rm = await people.hr.client.storage.from('staff-selfies').remove(duePaths)
    expect(rm.error).toBeNull()
    const run = await people.hr.client.rpc('record_selfie_purge', { p_paths: [...duePaths, recent!.selfie_path] })
    expect(run.error).toBeNull()
    expect(run.data).toMatchObject({ due_count: 2, deleted_count: 1, not_deleted: 1, retention_days: 30, trigger: 'manual' })
    expect(run.data.error).toMatch(/not deleted/)

    const row = await people.empA2.client.from('attendance_logs').select('*').eq('id', ins.data.id).single()
    expect(row.data.selfie_deleted_at).not.toBeNull()
    expect(row.data.selfie_purge_run).toBe(run.data.id)
    const recentRow = await people.empA.client.from('attendance_logs').select('selfie_deleted_at').eq('selfie_path', recent!.selfie_path).single()
    expect(recentRow.data!.selfie_deleted_at).toBeNull()

    expect(((await people.hr.client.from('selfie_purge_runs').select('id')).data ?? []).length).toBe(2)
    expect((await people.empA2.client.from('selfie_purge_runs').select('id')).data).toEqual([])
    const tamper = await service.from('attendance_logs').update({ selfie_deleted_at: null }).eq('id', ins.data.id)
    expect(tamper.error).not.toBeNull()
  })

  it('rejects selfies over 120 KB at the storage level', async () => {
    const big = new Uint8Array(130 * 1024)
    big.set(JPEG.subarray(0, 4))
    const path = `${people.empA.userId}/2026-12-10/${run}-big.jpg`
    const { error } = await people.empA.client.storage.from('staff-selfies').upload(path, big, { contentType: 'image/jpeg' })
    expect(error).not.toBeNull()
  })

  it('the daily Edge Function deletes expired files through the Storage API and records the run', async () => {
    const fn = `${url}/functions/v1/purge-selfies`
    const secret = process.env.PURGE_CRON_SECRET ?? 'local-dev-only-cron-secret-not-for-production'
    expect((await fetch(fn, { method: 'POST', headers: { 'x-purge-secret': 'nope' } })).status).toBe(401)
    expect((await fetch(fn, { method: 'POST' })).status).toBe(401)

    const { data: st } = await service.from('settings').select('id').single()
    await service.from('settings').update({ selfie_retention_days: 20 }).eq('id', st!.id)
    const { path } = await upload(people.empB)
    const ins = await service.from('attendance_logs').insert({
      employee_id: people.empB.employeeId, kind: 'in', status: 'accepted', work_date: '2026-11-01',
      recorded_at: '2026-11-01T01:00:00Z', latitude: SITE.lat, longitude: SITE.lng, accuracy_m: 10, selfie_path: path,
    }).select().single()
    expect(ins.error).toBeNull()
    const { data: fresh } = await people.empB.client.from('attendance_logs').select('selfie_path').eq('status', 'accepted').gte('work_date', '2026-12-01').limit(1).single()

    const res = await fetch(fn, { method: 'POST', headers: { 'x-purge-secret': secret } })
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.runs[0]).toMatchObject({ trigger: 'cron', deleted_count: 1, not_deleted: 0, run_by: null })

    // The real file is gone, the attendance row stays and is marked.
    expect((await people.hr.client.storage.from('staff-selfies').download(path)).error).not.toBeNull()
    const row = await people.empB.client.from('attendance_logs').select('*').eq('id', ins.data.id).single()
    expect(row.data.selfie_deleted_at).not.toBeNull()
    // Recent selfies are untouched.
    expect((await people.empB.client.storage.from('staff-selfies').download(fresh!.selfie_path)).error).toBeNull()

    // A day with nothing due still leaves a record.
    const again = await (await fetch(fn, { method: 'POST', headers: { 'x-purge-secret': secret } })).json()
    expect(again.runs).toHaveLength(1)
    expect(again.runs[0]).toMatchObject({ trigger: 'cron', due_count: 0 })
  })
})
