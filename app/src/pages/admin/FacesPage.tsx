// Face kiosk administration (PROTOTYPE): consent + enrolment, review, revoke, fallback requests, kiosk devices.
// No template is ever sent to or shown on this page; only statuses.
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAuth } from '../../auth/AuthContext'
import { FaceCamera, type FaceCameraHandle } from '../../components/FaceCamera'
import { beep } from '../../lib/face/beep'
import { detectFrame, loadEngine, MODEL_ID } from '../../lib/face/engine'
import { CHECK_FAILED_TEXT } from '../../lib/face/kioskApi'
import { ENROLL_POSES, inPose, POSE_ARROW, POSE_TEXT, POSE_TEXT_AT, poseHint, type Pose } from '../../lib/face/poses'
import { checkFrame, ISSUE_TEXT } from '../../lib/face/quality'
import { signedUrls } from '../../lib/selfie'
import { supabase } from '../../lib/supabase'
import { timeText } from '../../lib/time'

type Overview = {
  employee_id: string; employee_code: string; full_name: string; enrollment_id: string | null
  status: 'active' | 'pending_review' | 'rejected' | 'superseded' | 'deleted' | null
  review_reason: string | null; similar_to: { employee_id: string; similarity: number }[] | null
  sample_count: number | null; created_at: string | null; created_by_code: string | null; consent_active: boolean
}
type ManualReq = {
  id: string; requested_at: string; kind: 'in' | 'out'; employee_id: string; photo_path: string
  location_issue: string | null; distance_m: number | null; status: string
}
type Kiosk = { id: string; name: string; site_id: string; supervisor_id: string | null; active: boolean; revoked_at: string | null }
type PurgeRun = { id: number; ran_at: string; ran_by: string; templates_deleted: number; enrollments_closed: number; attempts_deleted: number }
type Site = { id: string; name: string }

const STATUS_TEXT: Record<string, string> = {
  active: 'ใช้งาน', pending_review: 'รอตรวจ', rejected: 'ไม่อนุมัติ', superseded: 'ถูกแทนที่', deleted: 'ถอนสิทธิ์/ลบแล้ว',
}

export function FacesPage() {
  const { employee } = useAuth()
  const isAdmin = employee?.role === 'admin'
  const [rows, setRows] = useState<Overview[]>([])
  const [manual, setManual] = useState<ManualReq[]>([])
  const [photos, setPhotos] = useState<Record<string, string>>({})
  const [kiosks, setKiosks] = useState<Kiosk[]>([])
  const [sites, setSites] = useState<Site[]>([])
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [method, setMethod] = useState<'quick' | 'head_turn' | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [enrolling, setEnrolling] = useState<Overview | null>(null)
  const [lastPurge, setLastPurge] = useState<PurgeRun | null>(null)

  const load = useCallback(async () => {
    const [o, m, k, s, f, pr] = await Promise.all([
      supabase.rpc('face_enrollment_overview'),
      supabase.from('kiosk_manual_requests').select('*').eq('status', 'pending').order('requested_at'),
      supabase.from('kiosk_devices').select('id, name, site_id, supervisor_id, active, revoked_at').order('registered_at'),
      supabase.from('work_sites').select('id, name').eq('active', true),
      supabase.from('face_settings').select('enabled, liveness_method').limit(1).maybeSingle(),
      supabase.from('face_purge_runs').select('*').order('ran_at', { ascending: false }).limit(1).maybeSingle(),
    ])
    setLastPurge((pr.data ?? null) as PurgeRun | null)
    if (o.error) setMsg(o.error.message)
    setRows((o.data ?? []) as Overview[])
    const reqs = (m.data ?? []) as ManualReq[]
    setManual(reqs)
    setKiosks((k.data ?? []) as Kiosk[])
    setSites((s.data ?? []) as Site[])
    setEnabled(f.data?.enabled ?? null)
    setMethod((f.data?.liveness_method ?? null) as 'quick' | 'head_turn' | null)
    if (reqs.length) setPhotos(await signedUrls(reqs.map((r) => r.photo_path)).catch(() => ({})))
  }, [])
  useEffect(() => { load() }, [load])

  const nameOf = (id: string) => rows.find((r) => r.employee_id === id)
  const ask = (q: string) => window.prompt(q)?.trim() ?? ''

  async function run(p: PromiseLike<{ error: { message: string } | null }>, ok: string) {
    const { error } = await p
    setMsg(error ? error.message : ok)
    await load()
  }

  async function approve(id: string, why: string) {
    const { data, error } = await supabase.rpc('kiosk_manual_decide', { p_id: id, p_approve: true, p_reason: why })
    if (error) setMsg(error.message)
    else if (data?.check_failed) setMsg(`ระบบไม่ให้อนุมัติ: ${CHECK_FAILED_TEXT[data.check_failed] ?? data.check_failed} (บันทึกเป็นปฏิเสธพร้อมเหตุผลแล้ว)`)
    else setMsg('อนุมัติแล้ว')
    await load()
  }
  const activeEmployees = rows

  if (enrolling) {
    return <EnrollFlow target={enrolling} onClose={() => { setEnrolling(null); load() }} />
  }

  return (
    <main className="page">
      <h1>สแกนใบหน้า (ต้นแบบ)</h1>
      <p className="proto-banner">ต้นแบบ: ใช้กับข้อมูลทดสอบหรืออาสาสมัครที่ให้ความยินยอมเท่านั้น</p>
      {msg && <p className="msg info">{msg}</p>}

      <section className="card">
        <h2>สถานะระบบ</h2>
        <p>ระบบสแกนใบหน้า: <b>{enabled === null ? '—' : enabled ? 'เปิด' : 'ปิด'}</b> (รุ่นโมเดล {MODEL_ID})</p>
        {isAdmin && enabled !== null && (
          <button className="secondary" onClick={() => run(
            supabase.from('face_settings').update({ enabled: !enabled }).neq('id', '00000000-0000-0000-0000-000000000000'),
            enabled ? 'ปิดระบบแล้ว' : 'เปิดระบบแล้ว')}>{enabled ? 'ปิดระบบ' : 'เปิดระบบ'}</button>
        )}
        <p>วิธีสแกนที่เครื่องลงเวลา: <b>{method === 'head_turn' ? 'หันศีรษะตามคำสั่ง' : method === 'quick' ? 'สแกนทันที (มองตรง นิ่ง ~1 วินาที)' : '—'}</b></p>
        {isAdmin && method && (
          <button className="secondary" onClick={() => {
            const next = method === 'quick' ? 'head_turn' : 'quick'
            if (next === 'quick' && !window.confirm('สแกนทันทีเร็วกว่า แต่กันการถือรูปหรือวิดีโอได้น้อยกว่าการหันศีรษะ (ซึ่งเองก็กันไม่ได้แน่นอน) ต้องมีผู้ดูแลเครื่องตลอด เปลี่ยนหรือไม่?')) return
            run(supabase.from('face_settings').update({ liveness_method: next }).neq('id', '00000000-0000-0000-0000-000000000000'), 'เปลี่ยนวิธีสแกนแล้ว')
          }}>{method === 'quick' ? 'เปลี่ยนเป็นหันศีรษะตามคำสั่ง' : 'เปลี่ยนเป็นสแกนทันที'}</button>
        )}
        <p className="muted small">ทั้งสองวิธีไม่ใช่การกันภาพปลอมที่เชื่อถือได้ แบบสแกนทันทีกันได้น้อยกว่า จึงต้องมีผู้ดูแลเครื่องทุกเครื่อง</p>
      </section>

      <section className="card">
        <h2>คำขอลงเวลารอตรวจ ({manual.length})</h2>
        {manual.length === 0 && <p className="muted">ไม่มีคำขอ</p>}
        {manual.map((r) => (
          <div key={r.id} className="list-row">
            {photos[r.photo_path] && <img src={photos[r.photo_path]} alt="รูปหลักฐาน" className="thumb" />}
            <div>
              <b>{nameOf(r.employee_id)?.employee_code} {nameOf(r.employee_id)?.full_name}</b><br />
              {timeText(r.requested_at)} · {r.kind === 'in' ? 'เข้างาน' : 'ออกงาน'}
              {r.location_issue && <span className="error small"> · ตำแหน่ง: {r.location_issue} ({r.distance_m} ม.)</span>}
            </div>
            <button className="primary" onClick={() => { const why = ask('เหตุผลที่อนุมัติ'); if (why) approve(r.id, why) }}>อนุมัติ</button>
            <button className="danger" onClick={() => { const why = ask('เหตุผลที่ไม่อนุมัติ'); if (why) run(supabase.rpc('kiosk_manual_decide', { p_id: r.id, p_approve: false, p_reason: why }), 'ไม่อนุมัติแล้ว') }}>ปฏิเสธ</button>
          </div>
        ))}
      </section>

      <section className="card">
        <h2>ใบหน้าที่ลงทะเบียน</h2>
        <table className="table">
          <thead><tr><th>รหัส</th><th>ชื่อ</th><th>สถานะ</th><th>ยินยอม</th><th></th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.employee_id}>
                <td>{r.employee_code}</td>
                <td>{r.full_name}</td>
                <td>
                  {r.status ? STATUS_TEXT[r.status] : 'ยังไม่ลงทะเบียน'}
                  {r.review_reason === 'similar_to_other' && (
                    <span className="error small"><br />คล้าย: {(r.similar_to ?? []).map((s) => `${nameOf(s.employee_id)?.employee_code ?? '?'} (${s.similarity})`).join(', ')}</span>
                  )}
                  {r.review_reason === 're_enroll' && <span className="muted small"><br />ลงทะเบียนใหม่แทนชุดเดิม</span>}
                </td>
                <td>{r.consent_active ? 'มี' : '—'}</td>
                <td className="actions">
                  <button className="secondary" onClick={() => setEnrolling(r)}>ลงทะเบียน</button>
                  {r.status === 'pending_review' && <>
                    <button className="primary" onClick={() => { const why = ask('เหตุผลที่อนุมัติ (ผู้ตรวจต้องไม่ใช่ผู้ลงทะเบียน)'); if (why) run(supabase.rpc('face_review_enrollment', { p_enrollment_id: r.enrollment_id, p_approve: true, p_reason: why }), 'อนุมัติแล้ว') }}>อนุมัติ</button>
                    <button className="secondary" onClick={() => { const why = ask('เหตุผลที่ไม่อนุมัติ'); if (why) run(supabase.rpc('face_review_enrollment', { p_enrollment_id: r.enrollment_id, p_approve: false, p_reason: why }), 'ไม่อนุมัติแล้ว') }}>ไม่อนุมัติ</button>
                  </>}
                  {(r.status === 'active' || r.status === 'pending_review' || r.consent_active) && (
                    <button className="danger" onClick={() => {
                      const why = ask('เหตุผลที่ถอนสิทธิ์และลบแม่แบบใบหน้า (ลบแล้วกู้คืนไม่ได้)')
                      if (!why) return
                      const withdraw = window.confirm('บันทึกว่าพนักงานถอนความยินยอมด้วยหรือไม่?')
                      run(supabase.rpc('face_revoke', { p_employee_id: r.employee_id, p_reason: why, p_withdraw_consent: withdraw }), 'ลบแม่แบบแล้ว')
                    }}>ถอนสิทธิ์/ลบ</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <h2>อุปกรณ์จุดลงเวลา</h2>
        {kiosks.map((k) => (
          <div key={k.id} className="list-row">
            <b>{k.name}</b> · {sites.find((s) => s.id === k.site_id)?.name ?? 'จุดที่ปิดแล้ว'} · {k.revoked_at ? 'ถอนสิทธิ์แล้ว' : 'อนุญาต'}
            {' · ผู้ดูแล: '}{k.supervisor_id ? (nameOf(k.supervisor_id)?.full_name ?? 'ไม่อยู่ในสถานะใช้งาน') : <span className="error">ยังไม่มี (เครื่องจะไม่ทำงาน)</span>}
            {!k.revoked_at && (
              <select value="" onChange={(e) => {
                const id = e.target.value; if (!id) return
                const why = ask('เหตุผลที่เปลี่ยนผู้ดูแลเครื่อง'); if (why) run(supabase.rpc('kiosk_set_supervisor', { p_kiosk_id: k.id, p_supervisor_id: id, p_reason: why }), 'เปลี่ยนผู้ดูแลแล้ว')
              }}>
                <option value="">เปลี่ยนผู้ดูแล…</option>
                {activeEmployees.map((e) => <option key={e.employee_id} value={e.employee_id}>{e.employee_code} {e.full_name}</option>)}
              </select>
            )}
            {!k.revoked_at && <button className="danger" onClick={() => { const why = ask('เหตุผลที่ถอนสิทธิ์เครื่อง'); if (why) run(supabase.rpc('kiosk_revoke', { p_kiosk_id: k.id, p_reason: why }), 'ถอนสิทธิ์เครื่องแล้ว') }}>ถอนสิทธิ์ทันที</button>}
          </div>
        ))}
        {isAdmin && <RegisterKiosk sites={sites} people={activeEmployees} onSaved={(m) => { setMsg(m); load() }} />}
        <p className="muted small">สร้างบัญชีอุปกรณ์ใน Supabase Authentication ก่อน (เช่น kiosk1@staff.qspd.local) แล้วลงทะเบียนที่นี่ บัญชีนี้ต้องไม่ใช่บัญชีพนักงาน
          ทุกเครื่องต้องมีผู้ดูแลที่อยู่ใกล้เครื่องขณะใช้งาน เพราะการตรวจภาพจริง/ภาพปลอมบนเครื่องเป็นเพียงการตรวจเบื้องต้น</p>
      </section>

      <section className="card">
        <h2>ลบข้อมูลใบหน้าที่หมดอายุ</h2>
        <p className="muted small">ระบบลบอัตโนมัติทุกวัน 02:30 น. ตามนโยบายที่เสนอ (รออนุมัติ): แม่แบบของผู้พ้นสภาพ 7 วันหลังวันออก, คำขอลงทะเบียนที่ไม่มีผู้ตรวจ 30 วัน, บันทึกการสแกน 90 วัน</p>
        <p>ครั้งล่าสุด: {lastPurge ? `${timeText(lastPurge.ran_at)} ลบแม่แบบ ${lastPurge.templates_deleted} รายการ, ปิดชุดใบหน้า ${lastPurge.enrollments_closed}, ลบบันทึกการสแกน ${lastPurge.attempts_deleted}` : 'ยังไม่เคยทำงาน'}</p>
        {isAdmin && <button className="secondary" onClick={() => run(supabase.rpc('face_purge_expired'), 'ลบข้อมูลหมดอายุแล้ว')}>ลบตอนนี้</button>}
      </section>
    </main>
  )
}

function RegisterKiosk({ sites, people, onSaved }: { sites: Site[]; people: Overview[]; onSaved: (m: string) => void }) {
  const [name, setName] = useState('')
  const [sup, setSup] = useState('')
  const [email, setEmail] = useState('')
  const [site, setSite] = useState('')
  return (
    <div className="row wrap">
      <input placeholder="ชื่อเครื่อง" value={name} onChange={(e) => setName(e.target.value)} />
      <input placeholder="อีเมลบัญชีอุปกรณ์" value={email} onChange={(e) => setEmail(e.target.value)} />
      <select value={site} onChange={(e) => setSite(e.target.value)}>
        <option value="">เลือกจุดลงเวลา</option>
        {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
      <select value={sup} onChange={(e) => setSup(e.target.value)}>
        <option value="">เลือกผู้ดูแลเครื่อง</option>
        {people.map((e) => <option key={e.employee_id} value={e.employee_id}>{e.employee_code} {e.full_name}</option>)}
      </select>
      <button className="primary" disabled={!name || !email || !site || !sup} onClick={async () => {
        const { error } = await supabase.rpc('kiosk_register', { p_name: name, p_login_email: email, p_site_id: site, p_supervisor_id: sup })
        onSaved(error ? error.message : 'ลงทะเบียนเครื่องแล้ว')
      }}>ลงทะเบียนเครื่อง</button>
    </div>
  )
}

type Sample = { pose: Pose; embedding: number[]; quality: Record<string, number> }

function EnrollFlow({ target, onClose }: { target: Overview; onClose: () => void }) {
  const cam = useRef<FaceCameraHandle>(null)
  const [consented, setConsented] = useState(target.consent_active)
  const [method, setMethod] = useState<'paper_signed' | 'in_app' | 'other'>('paper_signed')
  const [ticked, setTicked] = useState(false)
  const [samples, setSamples] = useState<Sample[]>([])
  const [hint, setHint] = useState('')
  const [ready, setReady] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const samplesRef = useRef(samples)
  useEffect(() => { samplesRef.current = samples }, [samples])

  useEffect(() => { if (consented) loadEngine().then(() => setReady(true)).catch((e) => setError(String(e))) }, [consented])

  useEffect(() => {
    if (!consented || !ready || result) return
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      const video = cam.current?.video
      const pose = ENROLL_POSES[samplesRef.current.length]
      if (stop || !pose) return
      if (video && video.readyState >= 2) {
        const frame = await detectFrame(video)
        const q = checkFrame(frame, false)
        if (!q.passed) setHint(ISSUE_TEXT[q.issues[0]])
        else if (!inPose(frame.faces[0], pose)) setHint(poseHint(frame.faces[0], pose))
        else if (frame.faces[0].embedding) {
          const f = frame.faces[0]
          setSamples((s) => [...s, { pose, embedding: f.embedding!, quality: { score: f.score, brightness: f.brightness, yaw: f.yaw, pitch: f.pitch } }])
          setHint('บันทึกมุมนี้แล้ว')
          beep()
        }
      }
      timer = setTimeout(tick, 400)
    }
    tick()
    return () => { stop = true; clearTimeout(timer) }
  }, [consented, ready, result])

  async function recordConsent() {
    const { error } = await supabase.rpc('face_record_consent', { p_employee_id: target.employee_id, p_notice_version: 'face-notice-v1-draft', p_method: method })
    if (error) setError(error.message)
    else setConsented(true)
  }

  async function submit() {
    setError(null)
    const { data, error } = await supabase.rpc('face_enroll', {
      p_employee_id: target.employee_id, p_model_id: MODEL_ID,
      p_samples: samples.map((s) => ({ embedding: s.embedding, pose: s.pose, quality: s.quality })),
    })
    if (error) { setError(error.message); setSamples([]); return }
    setResult(data.status === 'active' ? 'เปิดใช้งานแล้ว'
      : data.review_reason === 'similar_to_other' ? 'ยังไม่เปิดใช้: คล้ายใบหน้าของคนที่ลงทะเบียนแล้ว ต้องให้ผู้ตรวจอีกคนตรวจ'
      : 'ยังไม่เปิดใช้: เป็นการลงทะเบียนใหม่แทนชุดเดิม ต้องให้ผู้ตรวจอนุมัติ')
  }

  const done = samples.length >= ENROLL_POSES.length
  return (
    <main className="page">
      <h1>ลงทะเบียนใบหน้า: {target.employee_code} {target.full_name}</h1>
      {!consented ? (
        <div className="card">
          <p>ให้พนักงานอ่านหนังสือแจ้งการใช้ข้อมูลใบหน้า (ฉบับร่าง face-notice-v1-draft) ก่อน ถ้าไม่ยินยอม ให้ใช้การลงเวลาด้วยมือถือแบบเดิม ไม่มีผลต่อการจ้างงาน</p>
          <label><input type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} /> พนักงานยินยอมโดยชัดแจ้ง</label>
          <label>วิธียินยอม
            <select value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
              <option value="paper_signed">ลงชื่อในกระดาษ</option>
              <option value="in_app">ยืนยันในแอป</option>
              <option value="other">อื่น ๆ</option>
            </select>
          </label>
          {error && <p className="error">{error}</p>}
          <div className="row">
            <button className="secondary" onClick={onClose}>ไม่ยินยอม / ย้อนกลับ</button>
            <button className="primary" disabled={!ticked} onClick={recordConsent}>บันทึกความยินยอมและเริ่มถ่าย</button>
          </div>
        </div>
      ) : result ? (
        <div className="card"><p className="msg okm">{result}</p><button className="primary" onClick={onClose}>กลับ</button></div>
      ) : (
        <div className="card">
          {!done && (() => {
            const pose = ENROLL_POSES[samples.length]
            const saved = hint === 'บันทึกมุมนี้แล้ว'
            return <FaceCamera ref={cam} ring={saved ? 'ok' : 'idle'}
              overlay={ready && pose ? { text: saved ? '✓ บันทึกแล้ว' : `${POSE_ARROW[pose]} ${POSE_TEXT[pose]}`, at: POSE_TEXT_AT[pose] } : null} />
          })()}
          <p className="msg info">{!ready ? 'กำลังโหลดโมเดล…' : done ? 'ครบทุกมุมแล้ว' : `มุมที่ ${samples.length + 1}/${ENROLL_POSES.length}: ${POSE_TEXT[ENROLL_POSES[samples.length]]}${hint ? ` · ${hint}` : ''}`}</p>
          <p className="muted small">เก็บเฉพาะตัวเลขแม่แบบ ไม่เก็บรูปที่ใช้ลงทะเบียน และไม่ใช้เซลฟีเดิม</p>
          {error && <p className="error">{error}</p>}
          <div className="row">
            <button className="secondary" onClick={() => setSamples([])}>ถ่ายใหม่ทั้งหมด</button>
            <button className="secondary" onClick={onClose}>ยกเลิก</button>
            <button className="primary" disabled={!done} onClick={submit}>ส่งลงทะเบียน</button>
          </div>
        </div>
      )}
    </main>
  )
}
