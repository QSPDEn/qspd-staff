// Face-scan kiosk prototype against a LOCAL Supabase stack (real auth, PostgREST, storage, RLS).
// Uses SYNTHETIC face templates (random vectors), never real faces.
//   SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_KEY=... npm run test:integration
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { syntheticFace } from '../../src/lib/face/synthetic'

const url = process.env.SUPABASE_URL ?? ''
const anonKey = process.env.SUPABASE_ANON_KEY ?? ''
const serviceKey = process.env.SUPABASE_SERVICE_KEY ?? ''
const run = Date.now().toString(36)
const PASSWORD = 'Test-password-123'
const SITE = { lat: 13.7563, lng: 100.5018 }
const FAR = { lat: 13.7663, lng: 100.5018 }
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9])
const MODEL = 'human-3.3.6-faceres'
const QUALITY_OK = { passed: true }
const LIVE_OK = { passed: true, challenge: 'turn_right', antispoof: 0.9, liveness: 0.9 }

const opts = { db: { schema: 'staff' }, auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, serviceKey, opts)

type Person = { email: string; userId: string; client: SupabaseClient; employeeId?: string; code?: string }
const p: Record<string, Person> = {}
let siteId = ''
let kioskId = ''

// Synthetic identities: A, B (unrelated), L (lookalike of A, similarity about 0.8).
const faceA = syntheticFace(1)
const faceB = syntheticFace(2)
const faceL = syntheticFace(3, { like: faceA, similarity: 0.8 })
const faceStranger = syntheticFace(99)

async function makeUser(key: string) {
  const email = `${key}.${run}@test.local`
  const { data, error } = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  if (error) throw error
  const client = createClient(url, anonKey, opts)
  const { error: e2 } = await client.auth.signInWithPassword({ email, password: PASSWORD })
  if (e2) throw e2
  p[key] = { email, userId: data.user.id, client }
}

async function addEmployee(key: string, role: string) {
  const code = `F${key}-${run}`
  const { data, error } = await service.from('employees')
    .insert({ employee_code: code, full_name: `Face ${key}`, email: p[key].email, role, user_id: p[key].userId })
    .select().single()
  if (error) throw error
  p[key].employeeId = data.id
  p[key].code = code
}

let photoNo = 0
async function kioskPhoto(who: Person, folder = who.userId) {
  const path = `${folder}/2026-12-14/${run}-k${photoNo++}.jpg`
  const { error } = await who.client.storage.from('staff-selfies').upload(path, JPEG, { contentType: 'image/jpeg' })
  return { path, error }
}

function samples(face: ReturnType<typeof syntheticFace>, n = 5) {
  return Array.from({ length: n }, (_, i) => ({ embedding: face.sample(0.35, i + 1), pose: `pose${i}`, quality: { passed: true } }))
}

async function enroll(by: Person, emp: Person, face: ReturnType<typeof syntheticFace>, n = 5) {
  await by.client.rpc('face_record_consent', { p_employee_id: emp.employeeId, p_notice_version: 'v1-test', p_method: 'paper_signed' })
  return by.client.rpc('face_enroll', { p_employee_id: emp.employeeId, p_model_id: MODEL, p_samples: samples(face, n) })
}

function identify(kiosk: Person, embedding: number[], extra: Record<string, unknown> = {}) {
  return kiosk.client.rpc('kiosk_identify', {
    p_kind: 'in', p_model_id: MODEL, p_face_count: 1, p_embedding: embedding,
    p_quality: QUALITY_OK, p_liveness: LIVE_OK, ...extra,
  })
}

async function clock(kiosk: Person, attemptId: string, extra: Record<string, unknown> = {}) {
  const photo = (await kioskPhoto(kiosk)).path
  return kiosk.client.rpc('kiosk_clock', {
    p_attempt_id: attemptId, p_kind: 'in', p_request_id: crypto.randomUUID(),
    p_latitude: SITE.lat, p_longitude: SITE.lng, p_accuracy_m: 15, p_photo_path: photo, ...extra,
  })
}

describe.skipIf(!url || !serviceKey)('face kiosk prototype against local Supabase', () => {
  beforeAll(async () => {
    for (const k of ['admin', 'hr', 'hr2', 'empA', 'empB', 'empL', 'empW', 'empX', 'empP', 'empQ', 'sup', 'kiosk', 'kiosk2']) await makeUser(k)
    await addEmployee('admin', 'admin')
    await addEmployee('hr', 'hr')
    await addEmployee('hr2', 'hr')
    await addEmployee('empA', 'employee')
    await addEmployee('empB', 'employee')
    await addEmployee('empL', 'employee')
    for (const k of ['empW', 'empX', 'empP', 'empQ', 'sup']) await addEmployee(k, 'employee')
    const site = await service.from('work_sites')
      .insert({ name: `Kiosk site ${run}`, latitude: SITE.lat, longitude: SITE.lng, radius_m: 150 }).select().single()
    if (site.error) throw site.error
    siteId = site.data.id
  }, 60_000)

  beforeEach(async () => {
    // Other test files may deactivate sites they did not create; keep ours on.
    await service.from('work_sites').update({ active: true }).eq('id', siteId)
  })

  it('only an admin registers a kiosk; a kiosk login is never an employee and sees no staff data', async () => {
    const noSup = await p.admin.client.rpc('kiosk_register', { p_name: `K-${run}`, p_login_email: p.kiosk.email, p_site_id: siteId, p_supervisor_id: null })
    expect(noSup.error?.message).toMatch(/supervisor/)
    const byHr = await p.hr.client.rpc('kiosk_register', { p_name: `K-${run}`, p_login_email: p.kiosk.email, p_site_id: siteId, p_supervisor_id: p.hr2.employeeId })
    expect(byHr.error?.message).toMatch(/only an admin/)
    const empLogin = await p.admin.client.rpc('kiosk_register', { p_name: `KE-${run}`, p_login_email: p.empA.email, p_site_id: siteId, p_supervisor_id: p.hr2.employeeId })
    expect(empLogin.error?.message).toMatch(/belongs to an employee/)
    const ok = await p.admin.client.rpc('kiosk_register', { p_name: `K-${run}`, p_login_email: p.kiosk.email, p_site_id: siteId, p_supervisor_id: p.hr2.employeeId })
    expect(ok.error).toBeNull()
    kioskId = ok.data.id
    const ok2 = await p.admin.client.rpc('kiosk_register', { p_name: `K2-${run}`, p_login_email: p.kiosk2.email, p_site_id: siteId, p_supervisor_id: p.sup.employeeId })
    expect(ok2.error).toBeNull()

    // A kiosk login cannot be linked to an employee afterwards.
    const link = await service.from('employees').update({ user_id: p.kiosk.userId }).eq('id', p.empB.employeeId!)
    expect(link.error?.message).toMatch(/kiosk device/)

    for (const table of ['employees', 'attendance_logs', 'face_enrollments', 'kiosk_devices', 'face_settings', 'kiosk_match_attempts']) {
      const r = await p.kiosk.client.from(table).select('*')
      expect(r.data ?? []).toEqual([])
    }
    const who = await p.kiosk.client.rpc('kiosk_whoami')
    expect(who.data).toMatchObject({ is_kiosk: true, name: `K-${run}`, enabled: false, supervisor_name: 'Face hr2' })
    const hr = await p.kiosk.client.rpc('selfies_due', { p_limit: 5 })
    expect(hr.error?.message).toMatch(/only HR/)
  })

  it('everything kiosk-side refuses while the feature flag is off', async () => {
    const r = await identify(p.kiosk, faceA.sample(0.2, 50))
    expect(r.error?.message).toMatch(/turned off/)
  })

  it('enrolment needs permission and consent; templates are unreadable and encrypted', async () => {
    const noPerm = await enroll(p.hr, p.empA, faceA)
    expect(noPerm.error?.message).toMatch(/no permission/)
    expect((await p.hr.client.rpc('face_set_operator', { p_employee_id: p.hr.employeeId, p_can_enroll: true, p_can_review: false })).error?.message)
      .toMatch(/only an admin/)
    expect((await p.admin.client.rpc('face_set_operator', { p_employee_id: p.hr.employeeId, p_can_enroll: true, p_can_review: false })).error).toBeNull()
    expect((await p.admin.client.rpc('face_set_operator', { p_employee_id: p.hr2.employeeId, p_can_enroll: false, p_can_review: true })).error).toBeNull()

    const noConsent = await p.hr.client.rpc('face_enroll', { p_employee_id: p.empA.employeeId, p_model_id: MODEL, p_samples: samples(faceA) })
    expect(noConsent.error?.message).toMatch(/consent/)

    const a = await enroll(p.hr, p.empA, faceA)
    expect(a.error).toBeNull()
    expect(a.data).toMatchObject({ status: 'active' })
    const b = await enroll(p.hr, p.empB, faceB)
    expect(b.data).toMatchObject({ status: 'active' })

    const read = await p.hr.client.from('face_templates').select('*')
    expect(read.error).not.toBeNull()
    const kioskRead = await p.kiosk.client.from('face_templates').select('*')
    expect(kioskRead.error).not.toBeNull()

    const stored = await service.from('face_templates').select('embedding_enc').eq('employee_id', p.empA.employeeId!)
    expect(stored.data!.length).toBe(5)
    for (const row of stored.data!) expect(String(row.embedding_enc)).not.toMatch(/0\.\d{3}/)
    // No template numbers end up in the generic audit log.
    const audit = await service.from('audit_log').select('new_data').in('table_name', ['face_templates', 'face_enrollments'])
    expect(audit.data ?? []).toEqual([])
  })

  it('rejects samples that are not one person', async () => {
    const mixed = [...samples(faceB, 2), ...samples(faceStranger, 2)]
    await p.hr.client.rpc('face_record_consent', { p_employee_id: p.empL.employeeId, p_notice_version: 'v1-test', p_method: 'paper_signed' })
    const r = await p.hr.client.rpc('face_enroll', { p_employee_id: p.empL.employeeId, p_model_id: MODEL, p_samples: mixed })
    expect(r.error?.message).toMatch(/same person/)
  })

  it('a lookalike or a second enrolment waits for a different reviewer; never binds automatically', async () => {
    const l = await enroll(p.hr, p.empL, faceL)
    expect(l.error).toBeNull()
    expect(l.data.status).toBe('pending_review')
    expect(l.data.review_reason).toBe('similar_to_other')
    expect(JSON.stringify(l.data.similar_to)).toContain(p.empA.employeeId)

    const again = await enroll(p.hr, p.empA, faceA)
    expect(again.data).toMatchObject({ status: 'pending_review', review_reason: 're_enroll' })

    const own = await p.hr.client.rpc('face_review_enrollment', { p_enrollment_id: l.data.enrollment_id, p_approve: true, p_reason: 'checked' })
    expect(own.error?.message).toMatch(/no permission|different person/)
    const noReason = await p.hr2.client.rpc('face_review_enrollment', { p_enrollment_id: l.data.enrollment_id, p_approve: true, p_reason: '' })
    expect(noReason.error?.message).toMatch(/reason/)
    const ok = await p.hr2.client.rpc('face_review_enrollment', { p_enrollment_id: l.data.enrollment_id, p_approve: true, p_reason: 'different people, checked in person' })
    expect(ok.error).toBeNull()
    const reject = await p.hr2.client.rpc('face_review_enrollment', { p_enrollment_id: again.data.enrollment_id, p_approve: false, p_reason: 'not needed' })
    expect(reject.data.status).toBe('rejected')
    const left = await service.from('face_templates').select('id').eq('enrollment_id', again.data.enrollment_id)
    expect(left.data).toEqual([])

    const log = await p.hr.client.from('face_audit').select('action').eq('employee_id', p.empL.employeeId!)
    expect(log.data!.map((r) => r.action)).toEqual(expect.arrayContaining(['consent_recorded', 'enroll', 'enroll_approved']))
  })

  it('1:N identify: clear match only; no match, ambiguous, several faces, poor quality, liveness and model are refused', async () => {
    expect((await p.hr.client.from('face_settings').update({ enabled: true }).neq('id', '00000000-0000-0000-0000-000000000000')).data).toBeNull()
    const off = await p.kiosk.client.rpc('kiosk_whoami')
    expect(off.data.enabled).toBe(false) // HR cannot switch it on; only admin
    const on = await p.admin.client.from('face_settings').update({ enabled: true }).neq('id', '00000000-0000-0000-0000-000000000000')
    expect(on.error).toBeNull()

    const ok = await identify(p.kiosk, faceB.sample(0.35, 77))
    expect(ok.error).toBeNull()
    expect(ok.data).toMatchObject({ result: 'matched', employee_code: p.empB.code, full_name: 'Face empB', kind: 'in' })

    expect((await identify(p.kiosk, faceStranger.sample(0.35, 1))).data.result).toBe('no_match')
    const between = faceA.mix(faceL)
    expect((await identify(p.kiosk, between)).data.result).toBe('ambiguous')
    expect((await identify(p.kiosk, faceB.sample(0.35, 2), { p_face_count: 2 })).data.result).toBe('multi_face')
    expect((await identify(p.kiosk, faceB.sample(0.35, 3), { p_face_count: 0 })).data.result).toBe('no_face')
    expect((await identify(p.kiosk, faceB.sample(0.35, 4), { p_quality: { passed: false } })).data.result).toBe('low_quality')
    expect((await identify(p.kiosk, faceB.sample(0.35, 5), { p_liveness: { passed: false } })).data.result).toBe('liveness_failed')
    expect((await identify(p.kiosk, faceB.sample(0.35, 6), { p_model_id: 'other' })).data.result).toBe('model_mismatch')
    const badVector = await identify(p.kiosk, [1, 2, 3])
    expect(badVector.error?.message).toMatch(/1024 numbers/)

    // Non-matches never reveal a name.
    const nm = await identify(p.kiosk, faceStranger.sample(0.35, 9))
    expect(nm.data.full_name).toBeUndefined()

    const employeeCall = await identify(p.empA, faceA.sample(0.35, 9))
    expect(employeeCall.error?.message).toMatch(/not an active kiosk/)
  })

  it('records once, with server time and the existing rules; replays and reused matches add nothing', async () => {
    const m = await identify(p.kiosk, faceA.sample(0.35, 11))
    expect(m.data.result).toBe('matched')
    const before = Date.now()
    const photo = (await kioskPhoto(p.kiosk)).path
    const requestId = crypto.randomUUID()
    const args = {
      p_attempt_id: m.data.attempt_id, p_kind: 'in', p_request_id: requestId,
      p_latitude: SITE.lat, p_longitude: SITE.lng, p_accuracy_m: 15, p_photo_path: photo,
      p_device_time: '2000-01-01T00:00:00Z',
    }
    const first = await p.kiosk.client.rpc('kiosk_clock', args)
    expect(first.error).toBeNull()
    expect(first.data).toMatchObject({ status: 'accepted', verify_method: 'face_kiosk', kiosk_id: kioskId, employee_id: p.empA.employeeId })
    expect(Math.abs(new Date(first.data.recorded_at).getTime() - before)).toBeLessThan(60_000) // server clock, not device
    expect(first.data.late_seconds).not.toBeNull()

    const replay = await p.kiosk.client.rpc('kiosk_clock', args)
    expect(replay.data.id).toBe(first.data.id)
    const reuse = await clock(p.kiosk, m.data.attempt_id)
    expect(reuse.error?.message).toMatch(/already used/)

    const m2 = await identify(p.kiosk, faceA.sample(0.35, 12))
    const dup = await clock(p.kiosk, m2.data.attempt_id)
    expect(dup.data).toMatchObject({ status: 'rejected', reject_reason: 'duplicate' })

    const rows = await service.from('attendance_logs').select('id, status').eq('employee_id', p.empA.employeeId!)
    expect(rows.data!.filter((r) => r.status === 'accepted').length).toBe(1)
  })

  it('refuses forged or stale requests', async () => {
    const m = await identify(p.kiosk, faceB.sample(0.35, 21))
    const otherKiosk = await clock(p.kiosk2, m.data.attempt_id)
    expect(otherKiosk.error?.message).toMatch(/no valid match/)
    const asEmployee = await p.empB.client.rpc('kiosk_clock', {
      p_attempt_id: m.data.attempt_id, p_kind: 'in', p_request_id: crypto.randomUUID(),
      p_latitude: SITE.lat, p_longitude: SITE.lng, p_accuracy_m: 15, p_photo_path: 'x/y.jpg',
    })
    expect(asEmployee.error?.message).toMatch(/not an active kiosk/)
    const wrongKind = await clock(p.kiosk, m.data.attempt_id, { p_kind: 'out' })
    expect(wrongKind.error?.message).toMatch(/clock type changed/)
    const noPhoto = await p.kiosk.client.rpc('kiosk_clock', {
      p_attempt_id: m.data.attempt_id, p_kind: 'in', p_request_id: crypto.randomUUID(),
      p_latitude: SITE.lat, p_longitude: SITE.lng, p_accuracy_m: 15, p_photo_path: `${p.kiosk.userId}/none.jpg`,
    })
    expect(noPhoto.error?.message).toMatch(/photo not found/)
    const foreignFolder = await kioskPhoto(p.kiosk, p.empB.userId)
    expect(foreignFolder.error).not.toBeNull()

    await service.from('kiosk_match_attempts').update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq('id', m.data.attempt_id)
    const expired = await clock(p.kiosk, m.data.attempt_id)
    expect(expired.error?.message).toMatch(/expired/)

    const m2 = await identify(p.kiosk, faceB.sample(0.35, 22))
    const far = await clock(p.kiosk, m2.data.attempt_id, { p_latitude: FAR.lat, p_longitude: FAR.lng })
    expect(far.data).toMatchObject({ status: 'rejected', reject_reason: 'outside_area' })

    const fakeAttempt = await clock(p.kiosk, crypto.randomUUID())
    expect(fakeAttempt.error?.message).toMatch(/no valid match/)
  })

  it('"not me" cancels the match', async () => {
    const m = await identify(p.kiosk, faceB.sample(0.35, 31))
    expect((await p.kiosk.client.rpc('kiosk_cancel_match', { p_attempt_id: m.data.attempt_id, p_feedback: 'not_me' })).error).toBeNull()
    const after = await clock(p.kiosk, m.data.attempt_id)
    expect(after.error?.message).toMatch(/already used/)
  })

  it('fallback request: HR approves with a reason; time = request time; nobody approves their own', async () => {
    const photo = (await kioskPhoto(p.kiosk)).path
    const requestId = crypto.randomUUID()
    const args = {
      p_kind: 'out', p_employee_code: p.hr2.code, p_request_id: requestId,
      p_latitude: SITE.lat, p_longitude: SITE.lng, p_accuracy_m: 15, p_photo_path: photo,
    }
    const req = await p.kiosk.client.rpc('kiosk_manual_request', args)
    expect(req.error).toBeNull()
    expect(req.data.status).toBe('pending')
    const retry = await p.kiosk.client.rpc('kiosk_manual_request', args)
    expect(retry.data.requested_at).toBe(req.data.requested_at)
    const unknown = await p.kiosk.client.rpc('kiosk_manual_request', { ...args, p_request_id: crypto.randomUUID(), p_employee_code: 'nope' })
    expect(unknown.error?.message).toMatch(/not found/)

    const row = await p.hr.client.from('kiosk_manual_requests').select('*').eq('request_id', requestId).single()
    const pending = await service.from('attendance_logs').select('id').eq('employee_id', p.hr2.employeeId!)
    expect(pending.data).toEqual([]) // nothing is recorded (and nothing counts as absent) while pending

    const self = await p.hr2.client.rpc('kiosk_manual_decide', { p_id: row.data.id, p_approve: true, p_reason: 'it is me' })
    expect(self.error?.message).toMatch(/own request/)
    const byEmp = await p.empA.client.rpc('kiosk_manual_decide', { p_id: row.data.id, p_approve: true, p_reason: 'ok ok' })
    expect(byEmp.error?.message).toMatch(/no permission/)
    const ok = await p.hr.client.rpc('kiosk_manual_decide', { p_id: row.data.id, p_approve: true, p_reason: 'confirmed in person' })
    expect(ok.error).toBeNull()
    const log = await service.from('attendance_logs').select('*').eq('id', ok.data.attendance_id).single()
    expect(log.data).toMatchObject({ verify_method: 'kiosk_manual', approved_by: p.hr.employeeId, kind: 'out', status: 'accepted' })
    expect(new Date(log.data.recorded_at).getTime()).toBe(new Date(req.data.requested_at).getTime())
    const twice = await p.hr.client.rpc('kiosk_manual_decide', { p_id: row.data.id, p_approve: false, p_reason: 'again' })
    expect(twice.error?.message).toMatch(/not pending/)
  })

  it('kiosk photos: HR and the clocked employee may view; the kiosk and other employees may not', async () => {
    const log = await service.from('attendance_logs').select('selfie_path').eq('employee_id', p.empA.employeeId!)
      .eq('verify_method', 'face_kiosk').eq('status', 'accepted').single()
    const path = log.data!.selfie_path
    const sign = (c: SupabaseClient) => c.storage.from('staff-selfies').createSignedUrl(path, 60)
    expect((await sign(p.hr.client)).error).toBeNull()
    expect((await sign(p.empA.client)).error).toBeNull()
    expect((await sign(p.empB.client)).error).not.toBeNull()
    expect((await sign(p.kiosk.client)).error).not.toBeNull()
  })

  it('the existing phone clock-in still works and is marked selfie_gps', async () => {
    const path = `${p.empB.userId}/2026-12-14/${run}-own.jpg`
    expect((await p.empB.client.storage.from('staff-selfies').upload(path, JPEG, { contentType: 'image/jpeg' })).error).toBeNull()
    const r = await p.empB.client.rpc('clock_in_out', { p_kind: 'out', p_latitude: SITE.lat, p_longitude: SITE.lng, p_accuracy_m: 20, p_selfie_path: path })
    expect(r.error).toBeNull()
    expect(r.data).toMatchObject({ status: 'accepted', verify_method: 'selfie_gps', kiosk_id: null })
  })

  it('device-reported liveness and quality are stored as unverified; a kiosk without an active supervisor stops', async () => {
    const m = await identify(p.kiosk, faceB.sample(0.35, 81))
    expect(m.data.result).toBe('matched')
    const att = await service.from('kiosk_match_attempts').select('liveness, quality, supervisor_id').eq('id', m.data.attempt_id).single()
    expect(att.data).toMatchObject({
      liveness: { source: 'device', verified: false, reported: LIVE_OK },
      quality: { source: 'device', verified: false, reported: QUALITY_OK },
      supervisor_id: p.hr2.employeeId,
    })
    await p.kiosk.client.rpc('kiosk_cancel_match', { p_attempt_id: m.data.attempt_id, p_feedback: 'cancelled' })

    // Scan method: 'quick' (default) accepts a still front face; 'head_turn' cannot be skipped by the device.
    const who = await p.kiosk.client.rpc('kiosk_whoami')
    expect(who.data.liveness_method).toBe('quick')
    const byHr = await p.hr.client.from('face_settings').update({ liveness_method: 'head_turn' }).neq('id', '00000000-0000-0000-0000-000000000000').select()
    expect(byHr.data ?? []).toEqual([]) // only an admin may change it
    expect((await p.admin.client.from('face_settings').update({ liveness_method: 'head_turn' }).neq('id', '00000000-0000-0000-0000-000000000000')).error).toBeNull()
    const quickOnly = await identify(p.kiosk, faceB.sample(0.35, 85), { p_liveness: { passed: true, method: 'steady' } })
    expect(quickOnly.data.result).toBe('liveness_failed')
    const turned = await identify(p.kiosk, faceB.sample(0.35, 86), { p_liveness: { passed: true, method: 'head_turn_prompt' } })
    expect(turned.data.result).toBe('matched')
    await p.kiosk.client.rpc('kiosk_cancel_match', { p_attempt_id: turned.data.attempt_id, p_feedback: 'cancelled' })
    expect((await p.admin.client.from('face_settings').update({ liveness_method: 'quick' }).neq('id', '00000000-0000-0000-0000-000000000000')).error).toBeNull()
    const quick = await identify(p.kiosk, faceB.sample(0.35, 87), { p_liveness: { passed: true, method: 'steady' } })
    expect(quick.data.result).toBe('matched')
    await p.kiosk.client.rpc('kiosk_cancel_match', { p_attempt_id: quick.data.attempt_id, p_feedback: 'cancelled' })
    expect((await identify(p.kiosk, faceB.sample(0.35, 88), { p_liveness: { passed: false, method: 'steady' } })).data.result).toBe('liveness_failed')

    // kiosk2 is supervised by "sup"; when sup is no longer active the kiosk refuses until HR names someone else.
    expect((await identify(p.kiosk2, faceB.sample(0.35, 82))).error).toBeNull()
    await service.from('employees').update({ active: false }).eq('id', p.sup.employeeId!)
    const stopped = await identify(p.kiosk2, faceB.sample(0.35, 83))
    expect(stopped.error?.message).toMatch(/no active supervisor/)
    const k2 = await service.from('kiosk_devices').select('id').eq('name', `K2-${run}`).single()
    const byEmp = await p.empA.client.rpc('kiosk_set_supervisor', { p_kiosk_id: k2.data!.id, p_supervisor_id: p.hr.employeeId, p_reason: 'shift change' })
    expect(byEmp.error?.message).toMatch(/only HR/)
    const toInactive = await p.hr.client.rpc('kiosk_set_supervisor', { p_kiosk_id: k2.data!.id, p_supervisor_id: p.sup.employeeId, p_reason: 'shift change' })
    expect(toInactive.error?.message).toMatch(/active employee/)
    const set = await p.hr.client.rpc('kiosk_set_supervisor', { p_kiosk_id: k2.data!.id, p_supervisor_id: p.hr.employeeId, p_reason: 'shift change' })
    expect(set.error).toBeNull()
    expect((await identify(p.kiosk2, faceB.sample(0.35, 84))).error).toBeNull()
    const audit = await p.hr.client.from('face_audit').select('action').eq('ref_id', k2.data!.id).eq('action', 'kiosk_supervisor')
    expect(audit.data).toHaveLength(1)
  })

  it('fallback approval is refused (with reason + audit) when the employee is inactive or the request was outside the area', async () => {
    const request = async (who: Person, where = SITE) => {
      const requestId = crypto.randomUUID()
      const r = await p.kiosk.client.rpc('kiosk_manual_request', {
        p_kind: 'in', p_employee_code: who.code, p_request_id: requestId,
        p_latitude: where.lat, p_longitude: where.lng, p_accuracy_m: 15, p_photo_path: (await kioskPhoto(p.kiosk)).path,
      })
      expect(r.error).toBeNull()
      return (await p.hr.client.from('kiosk_manual_requests').select('*').eq('request_id', requestId).single()).data
    }
    const far = await request(p.empX, FAR)
    expect(far.location_issue).toBe('outside_area')
    const farDecision = await p.hr.client.rpc('kiosk_manual_decide', { p_id: far.id, p_approve: true, p_reason: 'seen in person' })
    expect(farDecision.error).toBeNull()
    expect(farDecision.data).toMatchObject({ status: 'rejected', check_failed: 'outside_area', attendance_id: null, decision_reason: 'seen in person' })

    const gone = await request(p.empX)
    await service.from('employees').update({ active: false }).eq('id', p.empX.employeeId!)
    const goneDecision = await p.hr.client.rpc('kiosk_manual_decide', { p_id: gone.id, p_approve: true, p_reason: 'seen in person' })
    expect(goneDecision.data).toMatchObject({ status: 'rejected', check_failed: 'employee_inactive', attendance_id: null })

    const rows = await service.from('attendance_logs').select('id').eq('employee_id', p.empX.employeeId!)
    expect(rows.data).toEqual([])
    const audit = await p.hr.client.from('face_audit').select('action, details').eq('employee_id', p.empX.employeeId!).eq('action', 'manual_check_failed')
    expect(audit.data!.map((a) => a.details.check_failed).sort()).toEqual(['employee_inactive', 'outside_area'])
  })

  it('an employee withdraws their own consent: templates deleted at once, an earlier match cannot clock', async () => {
    const faceW = syntheticFace(7)
    expect((await enroll(p.hr, p.empW, faceW)).data.status).toBe('active')
    const before = await p.empW.client.rpc('face_my_status')
    expect(before.data).toMatchObject({ consent_active: true, enrollment_status: 'active', templates: 5 })
    const other = await p.empA.client.rpc('face_my_status')
    expect(other.data.templates).toBeGreaterThan(0) // only ever your own record

    const scan = await identify(p.kiosk, faceW.sample(0.35, 1))
    expect(scan.data.result).toBe('matched')
    const w = await p.empW.client.rpc('face_withdraw_my_consent', { p_reason: 'ไม่ประสงค์ใช้ใบหน้า' })
    expect(w.error).toBeNull()
    expect(w.data).toMatchObject({ templates_deleted: 5, consent_withdrawn: true })

    expect((await service.from('face_templates').select('id').eq('employee_id', p.empW.employeeId!)).data).toEqual([])
    const late = await clock(p.kiosk, scan.data.attempt_id)
    expect(late.error?.message).toMatch(/revoked or replaced after the scan|match expired/)
    expect((await identify(p.kiosk, faceW.sample(0.35, 2))).data.result).toBe('no_match')
    const after = await p.empW.client.rpc('face_my_status')
    expect(after.data).toMatchObject({ consent_active: false, enrollment_status: null, templates: 0 })
    const audit = await p.hr.client.from('face_audit').select('action').eq('employee_id', p.empW.employeeId!).eq('action', 'consent_withdrawn_by_employee')
    expect(audit.data).toHaveLength(1)
    // A kiosk login has no employee record to withdraw.
    expect((await p.kiosk.client.rpc('face_withdraw_my_consent', {})).error?.message).toMatch(/no employee record/)
  })

  it('a match made before a re-enrolment or a consent withdrawal cannot be used to clock', async () => {
    // Re-enrolment approved after the scan: the old match is bound to the replaced face version.
    const scan = await identify(p.kiosk, faceA.sample(0.35, 61))
    expect(scan.data.result).toBe('matched')
    const re = await enroll(p.hr, p.empA, faceA)
    expect(re.data.status).toBe('pending_review')
    expect((await p.hr2.client.rpc('face_review_enrollment', { p_enrollment_id: re.data.enrollment_id, p_approve: true, p_reason: 'new photos, checked in person' })).error).toBeNull()
    const stale = await clock(p.kiosk, scan.data.attempt_id)
    expect(stale.error?.message).toMatch(/revoked or replaced after the scan/)

    // Consent withdrawn (recorded directly, as a later withdrawal screen would) after the scan.
    const scan2 = await identify(p.kiosk, faceA.sample(0.35, 62))
    expect(scan2.data.result).toBe('matched')
    expect((await service.from('face_consents').update({ withdrawn_at: new Date().toISOString(), withdraw_reason: 'test' })
      .eq('employee_id', p.empA.employeeId!).is('withdrawn_at', null)).error).toBeNull()
    const noConsent = await clock(p.kiosk, scan2.data.attempt_id)
    expect(noConsent.error?.message).toMatch(/consent was revoked after the scan/)

    const rows = await service.from('attendance_logs').select('id')
      .in('match_attempt_id', [scan.data.attempt_id, scan2.data.attempt_id])
    expect(rows.data).toEqual([])
  })

  it('scan passes -> face revoked -> confirming the clock is refused; revoking deletes templates; revoking the kiosk stops it', async () => {
    const scan = await identify(p.kiosk, faceB.sample(0.35, 40))
    expect(scan.data.result).toBe('matched')

    const r = await p.hr.client.rpc('face_revoke', { p_employee_id: p.empB.employeeId, p_reason: 'consent withdrawn', p_withdraw_consent: true })
    expect(r.error).toBeNull()
    expect(r.data.templates_deleted).toBe(5)
    const left = await service.from('face_templates').select('id').eq('employee_id', p.empB.employeeId!)
    expect(left.data).toEqual([])
    expect((await identify(p.kiosk, faceB.sample(0.35, 41))).data.result).toBe('no_match')
    const late = await clock(p.kiosk, scan.data.attempt_id)
    expect(late.error?.message).toMatch(/revoked or replaced after the scan/)
    expect((await service.from('attendance_logs').select('id').eq('match_attempt_id', scan.data.attempt_id)).data).toEqual([])

    const rev = await p.hr.client.rpc('kiosk_revoke', { p_kiosk_id: kioskId, p_reason: 'test revoke' })
    expect(rev.error).toBeNull()
    const after = await identify(p.kiosk, faceA.sample(0.35, 42))
    expect(after.error?.message).toMatch(/not an active kiosk/)
    const upload = await kioskPhoto(p.kiosk)
    expect(upload.error).not.toBeNull()
  })

  it('daily purge deletes expired face data for real and logs the run; only an admin or the job may run it', async () => {
    const faceP = syntheticFace(8)
    const faceQ = syntheticFace(9)
    expect((await enroll(p.hr, p.empP, faceP)).data.status).toBe('active')
    expect((await enroll(p.hr, p.empQ, faceQ)).data.status).toBe('active')
    const pending = await enroll(p.hr, p.empQ, faceQ)
    expect(pending.data.status).toBe('pending_review')
    // P left 10 days ago (policy: 7); Q's re-enrolment waited 31 days (policy: 30); one identify log is 100 days old.
    const tenDaysAgo = new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10)
    await service.from('employees').update({ active: false, left_on: tenDaysAgo }).eq('id', p.empP.employeeId!)
    await service.from('face_enrollments').update({ created_at: new Date(Date.now() - 31 * 86400_000).toISOString() }).eq('id', pending.data.enrollment_id)
    const old = await service.from('kiosk_match_attempts')
      .insert({ kiosk_id: kioskId, kind: 'in', result: 'no_match', at: new Date(Date.now() - 100 * 86400_000).toISOString(), top_candidates: [] })
      .select('id').single()
    expect(old.error).toBeNull()
    const count = async (q: { eq: [string, string] }) =>
      (await service.from('face_templates').select('id', { count: 'exact', head: true }).eq(...q.eq)).count
    expect(await count({ eq: ['employee_id', p.empP.employeeId!] })).toBe(5)
    expect(await count({ eq: ['enrollment_id', pending.data.enrollment_id] })).toBe(5)

    expect((await p.hr.client.rpc('face_purge_expired')).error?.message).toMatch(/only an admin/)
    const r = await p.admin.client.rpc('face_purge_expired')
    expect(r.error).toBeNull()
    expect(r.data.templates_deleted).toBeGreaterThanOrEqual(10)
    expect(r.data.attempts_deleted).toBeGreaterThanOrEqual(1)

    expect(await count({ eq: ['employee_id', p.empP.employeeId!] })).toBe(0)
    expect(await count({ eq: ['enrollment_id', pending.data.enrollment_id] })).toBe(0)
    expect(await count({ eq: ['employee_id', p.empQ.employeeId!] })).toBe(5) // Q's active enrolment is kept
    expect((await service.from('kiosk_match_attempts').select('id').eq('id', old.data!.id)).data).toEqual([])
    const enr = await service.from('face_enrollments').select('id, status').in('employee_id', [p.empP.employeeId!, p.empQ.employeeId!])
    expect(enr.data!.find((e) => e.id === pending.data.enrollment_id)!.status).toBe('rejected')
    expect(enr.data!.filter((e) => e.status === 'deleted')).toHaveLength(1)
    const runs = await p.hr.client.from('face_purge_runs').select('*').eq('id', r.data.id).single()
    expect(runs.data).toMatchObject({ ran_by: p.admin.employeeId })
    const audit = await p.hr.client.from('face_audit').select('details').eq('action', 'retention_delete').eq('employee_id', p.empP.employeeId!)
    expect(audit.data![0].details).toMatchObject({ reason: 'left_employment', templates_deleted: 5 })
    // Attendance rows are never touched by the purge.
    const again = await p.admin.client.rpc('face_purge_expired')
    expect(again.data.templates_deleted).toBe(0)
  })

  it('switching the feature off stops every kiosk', async () => {
    await p.admin.client.from('face_settings').update({ enabled: false }).neq('id', '00000000-0000-0000-0000-000000000000')
    const r = await identify(p.kiosk2, faceA.sample(0.35, 51))
    expect(r.error?.message).toMatch(/turned off/)
  })
})
