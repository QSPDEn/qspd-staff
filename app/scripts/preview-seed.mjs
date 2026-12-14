// Seeds a LOCAL Supabase stack (npx supabase start) with TEST accounts for trying the face-kiosk prototype
// on a notebook. Refuses to run against anything but localhost. No real people, no real data.
//   cd app && node scripts/preview-seed.mjs        (after: npx supabase start && npx supabase db reset)
// Writes app/.env.local for `npm run dev` (URL + anon key only; the service key never goes into the web app).
import { execSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'

// --random-password: for the iPhone preview, whose temporary HTTPS link is reachable from the internet,
// every test account gets a new random password (printed below). Otherwise the fixed notebook password.
const RANDOM = process.argv.includes('--random-password')
const PASSWORD = RANDOM ? `Qk-${randomBytes(9).toString('base64url')}` : 'Test-password-123'
const DOMAIN = 'staff.qspd.local'

const status = JSON.parse(execSync('npx -y supabase@3.5.0 status -o json', { cwd: '..', encoding: 'utf8' }))
const url = status.API_URL
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url ?? '')) {
  console.error(`Refusing: ${url} is not a local Supabase. This script is for the local test stack only.`)
  process.exit(1)
}
const db = { db: { schema: 'staff' }, auth: { persistSession: false, autoRefreshToken: false } }
const service = createClient(url, status.SERVICE_ROLE_KEY, db)

async function user(code) {
  const email = `${code.toLowerCase()}@${DOMAIN}`
  const { data, error } = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  if (error && !/already/i.test(error.message)) throw error
  if (data?.user) return data.user.id
  const { data: list } = await service.auth.admin.listUsers({ perPage: 1000 })
  const id = list.users.find((u) => u.email === email).id
  const upd = await service.auth.admin.updateUserById(id, { password: PASSWORD }) // keep the printed password true
  if (upd.error) throw upd.error
  return id
}

const SITE = { name: 'จุดทดสอบ (Notebook)', latitude: 13.7563, longitude: 100.5018, radius_m: 5000, max_accuracy_m: 1000 }
let siteId = (await service.from('work_sites').select('id').eq('name', SITE.name).maybeSingle()).data?.id
if (!siteId) {
  const ins = await service.from('work_sites').insert(SITE).select().single()
  if (ins.error) throw ins.error
  siteId = ins.data.id
}

const people = [
  ['T-ADMIN', 'ผู้ดูแลระบบ ทดสอบ', 'admin'],
  ['T-HR', 'ฝ่ายบุคคล ทดสอบ', 'hr'],
  ['T-HR2', 'ผู้ตรวจ ทดสอบ', 'hr'],
  ['T-001', 'พนักงานทดสอบ หนึ่ง', 'employee'],
  ['T-002', 'พนักงานทดสอบ สอง', 'employee'],
  ['T-003', 'พนักงานทดสอบ สาม', 'employee'],
]
const ids = {}
for (const [code, name, role] of people) {
  const uid = await user(code)
  const r = await service.from('employees').upsert(
    { employee_code: code, full_name: name, role, user_id: uid, email: `${code.toLowerCase()}@${DOMAIN}` },
    { onConflict: 'employee_code' }).select().single()
  if (r.error) throw r.error
  ids[code] = r.data.id
}
// T-HR enrols faces, T-HR2 reviews (a reviewer must be a different person from the one who enrolled).
for (const [code, enroll, review] of [['T-HR', true, false], ['T-HR2', false, true]]) {
  const r = await service.from('face_operators').upsert({ employee_id: ids[code], can_enroll: enroll, can_review: review })
  if (r.error) throw r.error
}

const kioskUid = await user('KIOSK1')
const k = await service.from('kiosk_devices').select('id').eq('user_id', kioskUid).maybeSingle()
if (!k.data) {
  const r = await service.from('kiosk_devices').insert(
    { name: 'เครื่องทดสอบ Notebook', user_id: kioskUid, site_id: siteId, supervisor_id: ids['T-HR'] })
  if (r.error) throw r.error
}
// The feature flag is switched on ONLY in this local test database.
const f = await service.from('face_settings').update({ enabled: true }).neq('id', '00000000-0000-0000-0000-000000000000')
if (f.error) throw f.error

writeFileSync('.env.local', `VITE_SUPABASE_URL=${url}\nVITE_SUPABASE_ANON_KEY=${status.ANON_KEY}\nVITE_LOGIN_EMAIL_DOMAIN=${DOMAIN}\n`)
// iPhone preview build: Supabase through the same HTTPS origin (vite preview proxies /sb to the local stack).
writeFileSync('.env.iphone.local', `VITE_SUPABASE_URL=/sb\nVITE_SUPABASE_ANON_KEY=${status.ANON_KEY}\nVITE_LOGIN_EMAIL_DOMAIN=${DOMAIN}\n`)
console.log(`Local test data ready (password for every account: ${PASSWORD})
  T-ADMIN  admin            T-HR  HR + enrols faces     T-HR2  HR + reviews
  T-001..T-003  test employees (no faces yet)          KIOSK1  kiosk device (supervisor T-HR)
  Work site "จุดทดสอบ (Notebook)" radius 5 km: log in as T-HR > สถานที่ and set it to your current position.
Next: npm run dev  then open http://localhost:5173  (iPhone: npm run preview:iphone, see docs/face-kiosk-iphone-preview-th.md)`)
