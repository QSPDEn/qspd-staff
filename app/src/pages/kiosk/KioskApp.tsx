// Shared kiosk screen (PROTOTYPE). Logged in with a kiosk device account, never an employee account.
// Flow: one face, good quality -> head-turn prompt (weak check) -> server 1:N identify -> person confirms ->
// evidence photo + server clock. "Saved" is shown only after the server returns the saved row.
import { useCallback, useEffect, useRef, useState } from 'react'
import { FaceCamera, snapshot, type FaceCameraHandle } from '../../components/FaceCamera'
import { detectFrame, loadEngine, MODEL_ID } from '../../lib/face/engine'
import {
  cancelMatch, clock, identify, manualRequest, REJECT_TEXT, RESULT_TEXT, uploadKioskPhoto, whoami,
  type ClockKind, type IdentifyResult, type KioskInfo,
} from '../../lib/face/kioskApi'
import {
  CHALLENGE_TEXT, checkFrame, ISSUE_TEXT, newChallenge, STEADY, stepChallenge, stepSteady, type ChallengeState, type FaceObs,
  type SteadyState,
} from '../../lib/face/quality'
import { getPosition, type Position } from '../../lib/geo'
import { timeText } from '../../lib/time'

type Matched = Extract<IdentifyResult, { result: 'matched' }>
type Pending = { attemptId: string; requestId: string; photo?: Blob; photoPath?: string }

type View =
  | { s: 'loading'; text: string }
  | { s: 'off'; text: string }
  | { s: 'scan'; hint: string; ok: boolean }
  | { s: 'challenge'; text: string }
  | { s: 'identifying' }
  | { s: 'confirm'; m: Matched; left: number }
  | { s: 'saving'; m: Matched }
  | { s: 'done'; m: Matched; at: string; kind: ClockKind }
  | { s: 'refused'; text: string; attemptId?: string }
  | { s: 'network'; text: string; m?: Matched }
  | { s: 'manual'; attemptId?: string }
  | { s: 'manual_sent'; at: string }

const CONFIRM_SECONDS = 8
const SCAN_INTERVAL_MS = 300

export function KioskApp({ userId, onSignOut }: { userId: string; onSignOut: () => void }) {
  const cam = useRef<FaceCameraHandle>(null)
  const [info, setInfo] = useState<KioskInfo | null>(null)
  const [kind, setKind] = useState<ClockKind>('in')
  const [view, setView] = useState<View>({ s: 'loading', text: 'กำลังโหลดโมเดลใบหน้า…' })
  const [serverOffsetMs, setServerOffsetMs] = useState(0)
  const [now, setNow] = useState(Date.now())
  const viewRef = useRef(view)
  const kindRef = useRef(kind)
  useEffect(() => { viewRef.current = view; kindRef.current = kind }, [view, kind])
  const challenge = useRef<ChallengeState | null>(null)
  const steady = useRef<SteadyState | null>(null)
  const frontFace = useRef<FaceObs | null>(null)
  const pending = useRef<Pending | null>(null)
  const position = useRef<Position | null>(null)
  const cooldownUntil = useRef(0)

  // Load device info + model.
  useEffect(() => {
    let alive = true
    ;(async () => {
      const w = await whoami()
      if (!alive) return
      if (!w.ok) { setView({ s: 'network', text: 'ติดต่อเซิร์ฟเวอร์ไม่ได้' }); return }
      setInfo(w.data)
      setServerOffsetMs(new Date(w.data.server_time).getTime() - Date.now())
      if (!w.data.is_kiosk) { setView({ s: 'off', text: 'บัญชีนี้ไม่ใช่อุปกรณ์จุดลงเวลาที่ได้รับอนุญาต' }); return }
      if (!w.data.enabled) { setView({ s: 'off', text: 'ระบบสแกนใบหน้าปิดอยู่ ใช้การลงเวลาด้วยมือถือแบบเดิม' }); return }
      if (w.data.model_id !== MODEL_ID) { setView({ s: 'off', text: 'รุ่นโมเดลไม่ตรงกับระบบ แจ้งผู้ดูแล' }); return }
      try {
        await loadEngine()
        if (alive) setView({ s: 'scan', hint: 'ยืนหน้ากล้องคนเดียว มองตรง', ok: false })
      } catch (e) {
        if (alive) setView({ s: 'off', text: `โหลดโมเดลไม่ได้: ${e instanceof Error ? e.message : e}` })
      }
    })()
    return () => { alive = false }
  }, [])

  // Clock + location refresh (the kiosk stays in one place; the server checks it on every save).
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    const refresh = () => getPosition(15000).then((p) => { position.current = p }).catch(() => undefined)
    refresh()
    const g = setInterval(refresh, 60_000)
    return () => { clearInterval(t); clearInterval(g) }
  }, [])

  const resetToScan = useCallback((hint = 'ยืนหน้ากล้องคนเดียว มองตรง') => {
    challenge.current = null
    steady.current = null
    frontFace.current = null
    pending.current = null
    setView({ s: 'scan', hint, ok: false })
  }, [])

  const runIdentify = useCallback(async (face: FaceObs, faceCount: number, method: 'steady' | 'head_turn_prompt') => {
    setView({ s: 'identifying' })
    const r = await identify({
      kind: kindRef.current, modelId: MODEL_ID, faceCount, embedding: face.embedding ?? null,
      quality: { passed: true, score: face.score, brightness: face.brightness, yaw: face.yaw, pitch: face.pitch },
      liveness: {
        // Device-side checks only; the server stores them as unverified reports.
        passed: method === 'steady' ? (steady.current?.count ?? 0) >= STEADY.frames : challenge.current?.phase === 'passed',
        method, challenge: method === 'head_turn_prompt' ? challenge.current?.dir : undefined,
        steady_frames: method === 'steady' ? steady.current?.count : undefined, antispoof: face.real, liveness: face.live,
      },
    })
    if (!r.ok) {
      setView(r.network ? { s: 'network', text: 'ติดต่อเซิร์ฟเวอร์ไม่ได้ ยังไม่ได้บันทึกเวลา' } : { s: 'refused', text: r.message })
      return
    }
    if (r.data.result !== 'matched') {
      setView({ s: 'refused', text: RESULT_TEXT[r.data.result], attemptId: r.data.attempt_id })
      return
    }
    pending.current = { attemptId: r.data.attempt_id, requestId: crypto.randomUUID() }
    // Evidence photo of this moment, taken before the person moves away.
    const video = cam.current?.video
    if (video) snapshot(video).then((b) => { if (pending.current) pending.current.photo = b }).catch(() => undefined)
    setView({ s: 'confirm', m: r.data, left: CONFIRM_SECONDS })
  }, [])

  // Detection loop.
  useEffect(() => {
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      if (stop) return
      const v = viewRef.current
      const video = cam.current?.video
      if ((v.s === 'scan' || v.s === 'challenge') && video && video.readyState >= 2 && Date.now() >= cooldownUntil.current) {
        try {
          const frame = await detectFrame(video)
          // The person may have pressed a button (e.g. fallback) while this frame was being analysed.
          if (stop || !['scan', 'challenge'].includes(viewRef.current.s)) { timer = setTimeout(tick, SCAN_INTERVAL_MS); return }
          const inChallenge = challenge.current && challenge.current.phase !== 'front1'
          const q = checkFrame(frame, !inChallenge)
          if (!q.passed && !(inChallenge && q.faceCount === 1)) {
            challenge.current = null
            steady.current = null
            setView({ s: 'scan', hint: ISSUE_TEXT[q.issues[0]], ok: false })
          } else {
            const face = frame.faces[0]
            if (info?.liveness_method !== 'head_turn') {
              // Quick scan: straight, one face, held still for about a second.
              steady.current = stepSteady(steady.current, face, frame.width)
              if (steady.current.count >= STEADY.frames && face.embedding) await runIdentify(face, q.faceCount, 'steady')
              else setView({ s: 'scan', hint: 'มองกล้องนิ่งๆ สักครู่…', ok: true })
            } else {
              const t = Date.now()
              challenge.current = stepChallenge(challenge.current ?? newChallenge(t), face.yaw, t)
              if (challenge.current.phase === 'front2' || challenge.current.phase === 'passed') {
                if (q.passed && face.embedding) frontFace.current = face
              }
              if (challenge.current.phase === 'passed' && frontFace.current) {
                await runIdentify(frontFace.current, 1, 'head_turn_prompt')
              } else if (challenge.current.phase === 'timeout') {
                challenge.current = null
                setView({ s: 'scan', hint: 'หมดเวลา ลองใหม่', ok: false })
              } else {
                setView({ s: 'challenge', text: CHALLENGE_TEXT[challenge.current.dir] })
              }
            }
          }
        } catch (e) {
          setView({ s: 'scan', hint: `ตรวจภาพไม่ได้: ${e instanceof Error ? e.message : e}`, ok: false })
        }
      }
      timer = setTimeout(tick, SCAN_INTERVAL_MS)
    }
    tick()
    return () => { stop = true; clearTimeout(timer) }
  }, [info, runIdentify])

  // Confirmation countdown; no answer = cancelled, nothing saved.
  useEffect(() => {
    if (view.s !== 'confirm') return
    if (view.left <= 0) {
      cancelMatch(view.m.attempt_id, 'timeout')
      resetToScan('หมดเวลายืนยัน ยังไม่ได้บันทึก')
      return
    }
    const t = setTimeout(() => setView({ ...view, left: view.left - 1 }), 1000)
    return () => clearTimeout(t)
  }, [view, resetToScan])

  async function save(m: Matched) {
    const p = pending.current
    const pos = position.current
    if (!p) { resetToScan(); return }
    if (!pos) { setView({ s: 'refused', text: 'ยังไม่ได้ตำแหน่งของเครื่อง ตรวจว่าอนุญาตตำแหน่งแล้ว' }); return }
    setView({ s: 'saving', m })
    if (!p.photoPath) {
      const video = cam.current?.video
      const blob = p.photo ?? (video ? await snapshot(video) : null)
      if (!blob) { setView({ s: 'refused', text: 'ถ่ายรูปหลักฐานไม่ได้' }); return }
      p.photo = blob
      const up = await uploadKioskPhoto(userId, blob)
      if (!up.ok) {
        setView(up.network ? { s: 'network', text: 'ส่งรูปไม่สำเร็จ ยังไม่ได้บันทึกเวลา', m } : { s: 'refused', text: up.message })
        return
      }
      p.photoPath = up.data
    }
    // Same requestId on every retry: the server returns the row it already saved instead of a second one.
    const r = await clock({
      attemptId: p.attemptId, kind: m.kind, requestId: p.requestId,
      lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy, photoPath: p.photoPath,
    })
    if (!r.ok) {
      setView(r.network ? { s: 'network', text: 'ติดต่อเซิร์ฟเวอร์ไม่ได้ ยังไม่ยืนยันว่าบันทึกแล้ว', m } : { s: 'refused', text: r.message })
      return
    }
    if (r.data.status !== 'accepted') {
      pending.current = null
      setView({ s: 'refused', text: REJECT_TEXT[r.data.reject_reason ?? ''] ?? `ไม่บันทึก: ${r.data.reject_reason}` })
      return
    }
    pending.current = null
    cooldownUntil.current = Date.now() + 6000
    setView({ s: 'done', m, at: r.data.recorded_at, kind: r.data.kind })
  }

  useEffect(() => {
    if (view.s !== 'done' && view.s !== 'refused' && view.s !== 'manual_sent') return
    const t = setTimeout(() => resetToScan(), view.s === 'refused' ? 6000 : 4000)
    return () => clearTimeout(t)
  }, [view, resetToScan])

  const serverNow = new Date(now + serverOffsetMs).toISOString()
  const ring = view.s === 'scan' ? (view.ok ? 'ok' : 'idle') : view.s === 'challenge' ? 'ok' : view.s === 'refused' ? 'bad' : 'idle'
  const showCam = ['scan', 'challenge', 'identifying', 'refused', 'manual'].includes(view.s)

  return (
    <main className="kiosk">
      <header className="kiosk-top">
        <span>{info?.name ?? 'จุดลงเวลา'} · {info?.site_name ?? ''}{info?.supervisor_name ? ` · ผู้ดูแล: ${info.supervisor_name}` : ''}</span>
        <span className={`pill ${kind}`}>{kind === 'in' ? 'เข้างาน' : 'ออกงาน'}</span>
      </header>
      {showCam && <FaceCamera ref={cam} ring={ring}
        overlay={view.s === 'challenge' ? { text: view.text, at: 'top' } : view.s === 'scan' ? { text: view.hint, at: 'top' } : null} />}

      {view.s === 'loading' && <p className="msg info">{view.text}</p>}
      {view.s === 'off' && (
        <div className="card"><p className="error">{view.text}</p><button className="secondary" onClick={onSignOut}>ออกจากระบบ</button></div>
      )}
      {view.s === 'scan' && <p className="msg info">{view.hint}</p>}
      {view.s === 'challenge' && <p className="msg info"><b>{view.text}</b></p>}
      {view.s === 'identifying' && <p className="msg info">กำลังตรวจสอบ…</p>}

      {view.s === 'confirm' && (
        <div className="kiosk-confirm">
          <p className="muted">ระบบคิดว่าคุณคือ</p>
          <p className="big">{view.m.full_name}</p>
          <p className="muted">รหัส {view.m.employee_code}</p>
          <p className={`big kind-${view.m.kind}`}>ลงเวลา: {view.m.kind === 'in' ? 'เข้างาน' : 'ออกงาน'}</p>
          <button className="primary huge" onClick={() => save(view.m)}>ยืนยัน</button>
          <button className="danger" onClick={() => { cancelMatch(view.m.attempt_id, 'not_me'); resetToScan('ยกเลิกแล้ว ยังไม่ได้บันทึก') }}>ไม่ใช่ฉัน</button>
          <p className="muted small">ยกเลิกอัตโนมัติใน {view.left} วินาที · ยังไม่บันทึกจนกว่าจะกดยืนยัน</p>
        </div>
      )}
      {view.s === 'saving' && <p className="msg info">กำลังบันทึก… อย่าเพิ่งออกจากหน้ากล้อง</p>}
      {view.s === 'done' && (
        <div className="kiosk-done">
          <p className="tick">✓</p>
          <p className="big">บันทึกแล้ว</p>
          <p>{view.m.full_name} · {view.m.employee_code}</p>
          <p className="big">{timeText(view.at)}</p>
          <p className="muted">{view.kind === 'in' ? 'เข้างาน' : 'ออกงาน'} · เวลาเซิร์ฟเวอร์ (เวลาไทย)</p>
        </div>
      )}
      {view.s === 'refused' && (
        <div>
          <p className="msg err">{view.text}<br />ยังไม่ได้บันทึกเวลา</p>
          <button className="secondary" onClick={() => resetToScan()}>ลองใหม่</button>
          <button className="secondary" onClick={() => setView({ s: 'manual', attemptId: view.attemptId })}>ให้ผู้ดูแลตรวจ (กรอกรหัส)</button>
        </div>
      )}
      {view.s === 'network' && (
        <div className="kiosk-done">
          <p className="tick bad">!</p>
          <p className="big bad">ยังไม่ได้บันทึกเวลา</p>
          <p>{view.text}</p>
          {view.m && <button className="primary" onClick={() => save(view.m!)}>ลองส่งอีกครั้ง</button>}
          <button className="secondary" onClick={() => resetToScan()}>เริ่มใหม่</button>
          <p className="muted small">ส่งซ้ำใช้เลขคำขอเดิม จึงไม่เกิดรายการซ้ำ ถ้ายังไม่ได้ ให้ลงเวลาด้วยมือถือตัวเองหรือแจ้ง HR</p>
        </div>
      )}
      {view.s === 'manual' && (
        <ManualForm kind={kind} attemptId={view.attemptId} userId={userId} cam={cam} position={position}
          onDone={(at) => setView({ s: 'manual_sent', at })} onCancel={() => resetToScan()} />
      )}
      {view.s === 'manual_sent' && (
        <div className="kiosk-done">
          <p className="big">ส่งคำขอแล้ว</p>
          <p>เวลาที่ขอ {timeText(view.at)} · สถานะ “รอ HR ตรวจ” (ยังไม่ใช่การลงเวลา และไม่ใช่ขาดงาน)</p>
        </div>
      )}

      {['scan', 'challenge', 'refused'].includes(view.s) && (
        <div className="row">
          <button className={kind === 'in' ? 'primary' : 'secondary'} onClick={() => { setKind('in'); resetToScan() }}>เข้างาน</button>
          <button className={kind === 'out' ? 'primary' : 'secondary'} onClick={() => { setKind('out'); resetToScan() }}>ออกงาน</button>
        </div>
      )}
      {['scan', 'challenge'].includes(view.s) && (
        // Always available: a face that is never detected (light, mask, camera) must not block clocking.
        <p className="center">
          <button className="secondary" onClick={() => setView({ s: 'manual' })}>สแกนไม่ได้? ให้ผู้ดูแลตรวจ (กรอกรหัส)</button>
        </p>
      )}
      <p className="muted small center">เวลาเซิร์ฟเวอร์ {timeText(serverNow)} (เวลาไทย)</p>
      <p className="proto-banner">ต้นแบบ — ใช้ภายใต้ผู้ดูแล ห้ามใช้เป็นหลักฐานเดียว</p>
    </main>
  )
}

function ManualForm(props: {
  kind: ClockKind; attemptId?: string; userId: string
  cam: React.RefObject<FaceCameraHandle | null>; position: React.RefObject<Position | null>
  onDone: (at: string) => void; onCancel: () => void
}) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const req = useRef<{ requestId: string; photoPath?: string }>({ requestId: crypto.randomUUID() })

  async function send() {
    setErr(null)
    const video = props.cam.current?.video
    const pos = props.position.current
    if (!video || !pos) { setErr('ยังไม่มีภาพหรือตำแหน่งของเครื่อง'); return }
    setBusy(true)
    try {
      if (!req.current.photoPath) {
        const up = await uploadKioskPhoto(props.userId, await snapshot(video))
        if (!up.ok) { setErr(up.network ? 'เครือข่ายขัดข้อง ยังไม่ได้ส่ง' : up.message); return }
        req.current.photoPath = up.data
      }
      const r = await manualRequest({
        kind: props.kind, code: code.trim(), requestId: req.current.requestId, lat: pos.lat, lng: pos.lng,
        accuracy: pos.accuracy, photoPath: req.current.photoPath, attemptId: props.attemptId,
      })
      if (!r.ok) { setErr(r.network ? 'เครือข่ายขัดข้อง ยังไม่ได้ส่ง กดส่งอีกครั้งได้' : r.message); return }
      props.onDone(r.data.requested_at)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card">
      <label>รหัสพนักงาน
        <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="off" />
      </label>
      <p className="muted small">เครื่องจะถ่ายรูปหลักฐานและส่งให้ HR ตรวจ เวลาที่ใช้คือเวลาที่ส่งคำขอนี้</p>
      {err && <p className="error small">{err}</p>}
      <div className="row">
        <button className="secondary" disabled={busy} onClick={props.onCancel}>ยกเลิก</button>
        <button className="primary" disabled={busy || code.trim().length === 0} onClick={send}>{busy ? 'กำลังส่ง…' : 'ถ่ายรูปและส่งคำขอ'}</button>
      </div>
    </div>
  )
}
