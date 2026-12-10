import { useCallback, useEffect, useState } from 'react'
import { isHr, useAuth, type Employee } from '../../auth/AuthContext'
import { SelfieThumb } from '../../components/SelfieThumb'
import { lateText, livePaths, SELFIE_EXPIRED, summarize, type AttendanceLog } from '../../lib/attendance'
import { mapsLink, type Site } from '../../lib/geo'
import { signedUrls } from '../../lib/selfie'
import { supabase } from '../../lib/supabase'
import { errorText, KIND_LABEL, rejectLabel } from '../../lib/text'
import { bangkokDate, dateText, timeText } from '../../lib/time'

export function AttendancePage() {
  const { employee: me } = useAuth()
  const [date, setDate] = useState(bangkokDate())
  const [people, setPeople] = useState<Employee[]>([])
  const [logs, setLogs] = useState<AttendanceLog[]>([])
  const [sites, setSites] = useState<Record<string, Site>>({})
  const [urls, setUrls] = useState<Record<string, string>>({})
  const [view, setView] = useState<'summary' | 'logs'>('summary')
  const [voiding, setVoiding] = useState<{ id: string; reason: string } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    // RLS returns only the people this login may see (HR: everyone, supervisor: own department).
    const [p, l, s] = await Promise.all([
      supabase.from('employees').select('*').order('employee_code'),
      supabase.from('attendance_logs').select('*').eq('work_date', date).order('recorded_at'),
      supabase.from('work_sites').select('*'),
    ])
    const err = p.error ?? l.error ?? s.error
    if (err) return setError(errorText(err))
    const rows = (l.data ?? []) as AttendanceLog[]
    setPeople((p.data ?? []) as Employee[])
    setLogs(rows)
    setSites(Object.fromEntries(((s.data ?? []) as Site[]).map((x) => [x.id, x])))
    setUrls(await signedUrls(livePaths(rows)).catch(() => ({})))
  }, [date])

  useEffect(() => { load() }, [load])

  async function doVoid() {
    if (!voiding) return
    const { error } = await supabase.rpc('void_attendance', { p_id: voiding.id, p_reason: voiding.reason })
    if (error) return setError(errorText(error))
    setVoiding(null)
    load()
  }

  const byId = Object.fromEntries(people.map((p) => [p.id, p]))
  const visible = people.filter((p) => p.active || logs.some((l) => l.employee_id === p.id))

  return (
    <main className="wide">
      <h1>การลงเวลา</h1>
      <div className="row toolbar">
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        <span>{dateText(date)}</span>
        <div className="tabs">
          <button className={view === 'summary' ? 'tab active' : 'tab'} onClick={() => setView('summary')}>สรุปรายคน</button>
          <button className={view === 'logs' ? 'tab active' : 'tab'} onClick={() => setView('logs')}>ทุกรายการ ({logs.length})</button>
        </div>
        <button className="secondary" onClick={load}>รีเฟรช</button>
      </div>
      {error && <p className="error">{error}</p>}

      {view === 'summary' && (
        <table>
          <thead><tr><th>รหัส</th><th>ชื่อ</th><th>แผนก</th><th>สถานะ</th><th>เข้าครั้งแรก</th><th>ออกครั้งสุดท้าย</th><th>ไม่ผ่าน</th></tr></thead>
          <tbody>
            {visible.map((p) => {
              const s = summarize(logs.filter((l) => l.employee_id === p.id))
              return (
                <tr key={p.id}>
                  <td>{p.employee_code}</td>
                  <td>{p.full_name}</td>
                  <td>{p.department ?? '-'}</td>
                  <td>
                    {!s.firstIn ? <span className="muted">ยังไม่ลงเวลา</span>
                      : <span className={s.firstInLateSeconds ? 'warn' : 'ok'}>{lateText(s.firstInLateSeconds) || 'ลงเวลาแล้ว'}</span>}
                  </td>
                  <td>{s.firstIn ? timeText(s.firstIn) : '-'}</td>
                  <td>{s.lastOut ? timeText(s.lastOut) : '-'}</td>
                  <td>{s.rejected || ''}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      <p className="muted small">“ยังไม่ลงเวลา” ไม่ใช่ “ขาดงาน” ระบบจะไม่สรุปว่าขาดงานจนกว่าจะตรวจวันทำงาน ใบลาที่อนุมัติ วันหยุด และรายการแก้ไขเวลาแล้ว · การสายเป็นข้อมูลเท่านั้น ไม่มีการหักเงินอัตโนมัติ</p>

      {view === 'logs' && (
        <table>
          <thead><tr><th>รูป</th><th>เวลา</th><th>ชื่อ</th><th>ประเภท</th><th>ผล</th><th>สถานที่ / ระยะ</th><th>ตำแหน่ง</th>{isHr(me) && <th></th>}</tr></thead>
          <tbody>
            {logs.map((l) => (
              <tr key={l.id} className={l.voided_at ? 'muted' : ''}>
                <td><SelfieThumb url={urls[l.selfie_path]} deleted={!!l.selfie_deleted_at} /></td>
                <td>{timeText(l.recorded_at)}</td>
                <td>{byId[l.employee_id]?.full_name ?? '?'}</td>
                <td>{KIND_LABEL[l.kind]}{l.late_seconds !== null && <div className={l.late_seconds > 0 ? 'warn' : 'ok'}>{lateText(l.late_seconds)}</div>}{l.selfie_deleted_at && <div className="muted small">{SELFIE_EXPIRED}</div>}</td>
                <td>
                  {l.status === 'accepted' ? <span className="ok">ผ่าน</span> : <span className="error">ไม่ผ่าน: {rejectLabel(l.reject_reason)}</span>}
                  {l.voided_at && <div>ยกเลิกแล้ว: {l.void_reason}</div>}
                </td>
                <td>{l.site_id ? sites[l.site_id]?.name : '-'}{l.distance_m !== null && <> · {l.distance_m} ม.</>} <span className="muted">±{Math.round(l.accuracy_m)} ม.</span></td>
                <td><a href={mapsLink(l.latitude, l.longitude)} target="_blank" rel="noreferrer">แผนที่</a></td>
                {isHr(me) && (
                  <td>
                    {!l.voided_at && l.status === 'accepted' && (
                      voiding?.id === l.id ? (
                        <span className="row">
                          <input placeholder="เหตุผล" value={voiding.reason} onChange={(e) => setVoiding({ id: l.id, reason: e.target.value })} />
                          <button className="danger" onClick={doVoid}>ยืนยันยกเลิก</button>
                          <button className="secondary" onClick={() => setVoiding(null)}>ปิด</button>
                        </span>
                      ) : (
                        <button className="link" onClick={() => setVoiding({ id: l.id, reason: '' })}>ยกเลิกรายการ</button>
                      )
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  )
}
