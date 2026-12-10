import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { SelfieCamera } from '../components/SelfieCamera'
import { lateText, nextKind, type AttendanceLog } from '../lib/attendance'
import { checkSites, getPosition, type Position, type Site, type SiteCheck } from '../lib/geo'
import { uploadSelfie } from '../lib/selfie'
import { supabase } from '../lib/supabase'
import { errorText, KIND_LABEL, rejectLabel, type ClockKind } from '../lib/text'
import { bangkokDate, dateText, timeText } from '../lib/time'

type Step =
  | { name: 'idle' }
  | { name: 'locating'; kind: ClockKind }
  | { name: 'located'; kind: ClockKind; pos: Position; check: SiteCheck }
  | { name: 'camera'; kind: ClockKind; pos: Position }
  | { name: 'saving'; kind: ClockKind; pos: Position }
  | { name: 'done'; log: AttendanceLog }

export function ClockPage() {
  const { employee, session } = useAuth()
  const [sites, setSites] = useState<Site[]>([])
  const [today, setToday] = useState<AttendanceLog[]>([])
  const [step, setStep] = useState<Step>({ name: 'idle' })
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(new Date())

  const load = useCallback(async () => {
    if (!employee) return
    const [s, l] = await Promise.all([
      supabase.from('work_sites').select('*').eq('active', true),
      supabase.from('attendance_logs').select('*').eq('employee_id', employee.id).eq('work_date', bangkokDate()).order('recorded_at'),
    ])
    if (s.error || l.error) setError(errorText(s.error ?? l.error))
    setSites((s.data ?? []) as Site[])
    setToday((l.data ?? []) as AttendanceLog[])
  }, [employee])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(t)
  }, [])

  if (!employee || !session) return null

  async function locate(kind: ClockKind) {
    setError(null)
    setStep({ name: 'locating', kind })
    try {
      const pos = await getPosition()
      setStep({ name: 'located', kind, pos, check: checkSites(pos, sites, employee!.work_site_id) })
    } catch (e) {
      setError(errorText(e))
      setStep({ name: 'idle' })
    }
  }

  async function save(kind: ClockKind, pos: Position, photo: Blob) {
    setStep({ name: 'saving', kind, pos })
    setError(null)
    try {
      const path = await uploadSelfie(session!.user.id, photo)
      const { data, error } = await supabase.rpc('clock_in_out', {
        p_kind: kind,
        p_latitude: pos.lat,
        p_longitude: pos.lng,
        p_accuracy_m: pos.accuracy,
        p_selfie_path: path,
        p_device_time: new Date().toISOString(),
        p_user_agent: navigator.userAgent,
      })
      if (error) throw error
      setStep({ name: 'done', log: data as AttendanceLog })
      load()
    } catch (e) {
      setError(errorText(e))
      setStep({ name: 'camera', kind, pos })
    }
  }

  const suggested = nextKind(today)
  const accepted = today.filter((l) => l.status === 'accepted' && !l.voided_at)

  return (
    <main>
      <section className="card center">
        <div className="muted">{dateText(bangkokDate(now))}</div>
        <div className="clock">{timeText(now.toISOString())}</div>
        <div>{employee.full_name}{employee.nickname ? ` (${employee.nickname})` : ''} · {employee.employee_code}</div>
      </section>

      {error && <p className="error card">{error}</p>}

      {step.name === 'idle' && (
        <section className="stack">
          <button className={suggested === 'in' ? 'primary big' : 'secondary big'} onClick={() => locate('in')}>ลงเวลาเข้างาน</button>
          <button className={suggested === 'out' ? 'primary big' : 'secondary big'} onClick={() => locate('out')}>ลงเวลาออกงาน</button>
          <p className="muted small">ระบบจะตรวจตำแหน่งของคุณกับพื้นที่บริษัท แล้วให้ถ่ายเซลฟี</p>
        </section>
      )}

      {step.name === 'locating' && <p className="card center">กำลังหาตำแหน่ง… (อาจใช้เวลาสักครู่)</p>}

      {step.name === 'located' && (
        <section className="card">
          <h2>{KIND_LABEL[step.kind]}: ตรวจตำแหน่ง</h2>
          {step.check.ok ? (
            <p className="ok">อยู่ในพื้นที่ “{step.check.site.name}” ห่าง {Math.round(step.check.distance)} ม. (ความแม่นยำ ±{Math.round(step.pos.accuracy)} ม.)</p>
          ) : (
            <p className="error">
              {rejectLabel(step.check.reason)}
              {step.check.site && step.check.distance !== undefined && (
                <> · ห่าง “{step.check.site.name}” {Math.round(step.check.distance)} ม. (ต้องไม่เกิน {step.check.site.radius_m} ม.)</>
              )}
              {step.check.reason === 'low_accuracy' && step.check.site && (
                <> · ความแม่นยำ ±{Math.round(step.pos.accuracy)} ม. (ต้องไม่เกิน {step.check.site.max_accuracy_m} ม.) ลองเปิด GPS/Wi-Fi หรือออกไปที่โล่ง</>
              )}
            </p>
          )}
          <div className="row">
            <button className="secondary" onClick={() => setStep({ name: 'idle' })}>ยกเลิก</button>
            {step.check.ok ? (
              <button className="primary" onClick={() => setStep({ name: 'camera', kind: step.kind, pos: step.pos })}>ถัดไป: ถ่ายเซลฟี</button>
            ) : (
              <button className="primary" onClick={() => locate(step.kind)}>หาตำแหน่งใหม่</button>
            )}
          </div>
        </section>
      )}

      {(step.name === 'camera' || step.name === 'saving') && (
        <section className="card">
          <h2>{KIND_LABEL[step.kind]}: ถ่ายเซลฟี</h2>
          <SelfieCamera
            busy={step.name === 'saving'}
            onCancel={() => setStep({ name: 'idle' })}
            onConfirm={(photo) => save(step.kind, step.pos, photo)}
          />
        </section>
      )}

      {step.name === 'done' && (
        <section className="card center">
          {step.log.status === 'accepted' ? (
            <p className="ok big-text">✓ บันทึก{KIND_LABEL[step.log.kind]}แล้ว เวลา {timeText(step.log.recorded_at)}
              {step.log.late_seconds !== null && <><br /><span className={step.log.late_seconds > 0 ? 'warn' : 'ok'}>{lateText(step.log.late_seconds)}</span></>}</p>
          ) : (
            <p className="error big-text">ไม่ผ่าน: {rejectLabel(step.log.reject_reason)}<br /><span className="small">ระบบเก็บความพยายามนี้ไว้ให้ HR ตรวจ</span></p>
          )}
          <button className="secondary" onClick={() => setStep({ name: 'idle' })}>ตกลง</button>
        </section>
      )}

      <section className="card">
        <h2>วันนี้</h2>
        {accepted.length === 0 && <p className="muted">ยังไม่มีการลงเวลา</p>}
        <ul className="plain">
          {today.map((l) => (
            <li key={l.id} className={l.status === 'accepted' && !l.voided_at ? '' : 'muted'}>
              {timeText(l.recorded_at)} · {KIND_LABEL[l.kind]}
              {l.late_seconds !== null && <> · {lateText(l.late_seconds)}</>}
              {l.status === 'rejected' && <> · ไม่ผ่าน ({rejectLabel(l.reject_reason)})</>}
              {l.voided_at && <> · HR ยกเลิก: {l.void_reason}</>}
            </li>
          ))}
        </ul>
      </section>
    </main>
  )
}
