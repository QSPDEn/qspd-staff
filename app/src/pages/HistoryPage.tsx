import { useEffect, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { SelfieThumb } from '../components/SelfieThumb'
import { lateText, livePaths, SELFIE_EXPIRED, type AttendanceLog } from '../lib/attendance'
import { signedUrls } from '../lib/selfie'
import { supabase } from '../lib/supabase'
import { errorText, KIND_LABEL, rejectLabel } from '../lib/text'
import { addDays, bangkokDate, dateText, timeText } from '../lib/time'

export function HistoryPage() {
  const { employee } = useAuth()
  const [logs, setLogs] = useState<AttendanceLog[]>([])
  const [urls, setUrls] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!employee) return
    ;(async () => {
      const { data, error } = await supabase
        .from('attendance_logs')
        .select('*')
        .eq('employee_id', employee.id)
        .gte('work_date', addDays(bangkokDate(), -31))
        .order('recorded_at', { ascending: false })
      if (error) return setError(errorText(error))
      const rows = (data ?? []) as AttendanceLog[]
      setLogs(rows)
      setUrls(await signedUrls(livePaths(rows)).catch(() => ({})))
    })()
  }, [employee])

  const days = [...new Set(logs.map((l) => l.work_date))]
  return (
    <main>
      <h1>ประวัติลงเวลา 31 วันล่าสุด</h1>
      {error && <p className="error">{error}</p>}
      {days.length === 0 && <p className="muted">ยังไม่มีข้อมูล</p>}
      {days.map((d) => (
        <section className="card" key={d}>
          <h2>{dateText(d)}</h2>
          <ul className="plain">
            {logs.filter((l) => l.work_date === d).map((l) => (
              <li key={l.id} className={'log ' + (l.status === 'accepted' && !l.voided_at ? '' : 'muted')}>
                <SelfieThumb url={urls[l.selfie_path]} deleted={!!l.selfie_deleted_at} />
                <span>
                  {timeText(l.recorded_at)} · {KIND_LABEL[l.kind]}
                  {l.late_seconds !== null && <> · <span className={l.late_seconds > 0 ? 'warn' : 'ok'}>{lateText(l.late_seconds)}</span></>}
                  {l.distance_m !== null && <> · ห่าง {l.distance_m} ม.</>}
                  {l.selfie_deleted_at && <><br /><span className="muted small">{SELFIE_EXPIRED}</span></>}
                  {l.status === 'rejected' && <><br />ไม่ผ่าน: {rejectLabel(l.reject_reason)}</>}
                  {l.voided_at && <><br />HR ยกเลิก: {l.void_reason}</>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </main>
  )
}
