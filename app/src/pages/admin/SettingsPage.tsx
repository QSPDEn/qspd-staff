import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useAuth } from '../../auth/AuthContext'
import { SELFIE_BUCKET, supabase } from '../../lib/supabase'
import { errorText } from '../../lib/text'
import { dateText, timeText } from '../../lib/time'

type Settings = { id: string; timezone: string; work_start_time: string; selfie_retention_days: number | null; updated_at: string }
type PurgeRun = { id: string; run_at: string; trigger: 'manual' | 'cron'; error: string | null; retention_days: number | null; cutoff_date: string | null; due_count: number; deleted_count: number; not_deleted: number; orphan_deleted: number }

export function SettingsPage() {
  const { employee } = useAuth()
  const isAdmin = employee?.role === 'admin'
  const [settings, setSettings] = useState<Settings | null>(null)
  const [start, setStart] = useState('')
  const [days, setDays] = useState('')
  const [due, setDue] = useState<number | null>(null)
  const [runs, setRuns] = useState<PurgeRun[]>([])
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [purging, setPurging] = useState(false)

  const load = useCallback(async () => {
    const [s, r, d] = await Promise.all([
      supabase.from('settings').select('*').single(),
      supabase.from('selfie_purge_runs').select('*').order('run_at', { ascending: false }).limit(20),
      supabase.rpc('selfies_due', { p_limit: 1000 }),
    ])
    if (s.error) return setMsg({ ok: false, text: errorText(s.error) })
    const row = s.data as Settings
    setSettings(row)
    setStart(row.work_start_time)
    setDays(row.selfie_retention_days?.toString() ?? '')
    setRuns((r.data ?? []) as PurgeRun[])
    setDue(d.error ? null : (d.data as unknown[]).length)
  }, [])
  useEffect(() => { load() }, [load])

  async function save(e: FormEvent) {
    e.preventDefault()
    if (!settings) return
    const n = days.trim() === '' ? null : Number(days)
    if (n !== null && (!Number.isInteger(n) || n < 1 || n > 3650)) return setMsg({ ok: false, text: 'จำนวนวันเก็บเซลฟีต้องเป็นเลขจำนวนเต็ม 1–3650 หรือเว้นว่าง' })
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(start)) return setMsg({ ok: false, text: 'เวลาเข้างานไม่ถูกต้อง' })
    const t = start.length === 5 ? `${start}:00` : start
    if (n !== null && n !== settings.selfie_retention_days && !confirm(`ยืนยันเก็บเซลฟี ${n} วัน? รูปที่เก่ากว่านี้จะลบได้และกู้คืนไม่ได้`)) return
    const { error } = await supabase.from('settings').update({ work_start_time: t, selfie_retention_days: n }).eq('id', settings.id)
    setMsg(error ? { ok: false, text: errorText(error) } : { ok: true, text: 'บันทึกการตั้งค่าแล้ว มีผลกับการลงเวลาครั้งถัดไป' })
    load()
  }

  async function purge() {
    if (!confirm('ลบเซลฟีที่เกินระยะเวลาจัดเก็บ? ลบแล้วกู้คืนไม่ได้ ประวัติลงเวลายังอยู่ครบ')) return
    setPurging(true)
    setMsg(null)
    let deleted = 0
    let failed = 0
    try {
      for (let round = 0; round < 20; round++) {
        const { data, error } = await supabase.rpc('selfies_due', { p_limit: 500 })
        if (error) throw error
        const paths = (data as { path: string }[]).map((d) => d.path)
        if (paths.length === 0) break
        for (let i = 0; i < paths.length; i += 100) {
          const { error: rmErr } = await supabase.storage.from(SELFIE_BUCKET).remove(paths.slice(i, i + 100))
          if (rmErr) throw rmErr
        }
        // The database checks which files are really gone and records the result.
        const { data: run, error: recErr } = await supabase.rpc('record_selfie_purge', { p_paths: paths })
        if (recErr) throw recErr
        const r = run as PurgeRun
        deleted += r.deleted_count + r.orphan_deleted
        failed += r.not_deleted
        if (r.not_deleted === paths.length) break
      }
      setMsg({ ok: failed === 0, text: `ลบแล้ว ${deleted} รูป${failed ? ` · ลบไม่สำเร็จ ${failed} รูป` : ''}` })
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    }
    setPurging(false)
    load()
  }

  if (!settings) return <main className="wide">{msg && <p className="error">{msg.text}</p>}</main>
  return (
    <main className="wide">
      <h1>ตั้งค่าระบบ</h1>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      <form className="card" onSubmit={save}>
        <label>เขตเวลา<input value={`${settings.timezone} (เวลาประเทศไทย)`} disabled /></label>
        <label>เวลาเข้างาน (ลงเวลาตรงวินาทีนี้ถือว่าตรงเวลา ช้ากว่า 1 วินาทีขึ้นไปถือว่าสาย)
          <input type="time" step={1} value={start} onChange={(e) => setStart(e.target.value)} disabled={!isAdmin} />
        </label>
        <label>เก็บเซลฟีกี่วัน (นับจากวันที่ลงเวลา, เว้นว่าง = เก็บไว้ ไม่ลบ)
          <input type="number" min={1} max={3650} value={days} onChange={(e) => setDays(e.target.value)} disabled={!isAdmin} />
        </label>
        <p className="muted small">การสายเป็นข้อมูลเท่านั้น ระบบไม่หักเงินเดือนอัตโนมัติ · เปลี่ยนเวลาเข้างานแล้วไม่ย้อนไปแก้รายการเดิม · ปรับล่าสุด {dateText(settings.updated_at.slice(0, 10))} {timeText(settings.updated_at)}</p>
        {isAdmin ? <button className="primary">บันทึก</button> : <p className="muted small">เฉพาะผู้ดูแลระบบแก้ไขค่าเหล่านี้ได้</p>}
      </form>

      <section className="card">
        <h2>ลบเซลฟีที่หมดอายุการจัดเก็บ</h2>
        {settings.selfie_retention_days === null ? (
          <p className="muted">ยังไม่ได้กำหนดจำนวนวันเก็บเซลฟี ระบบจึงยังไม่ลบรูปใด ๆ</p>
        ) : (
          <>
            <p>รูปที่ลงเวลาก่อน {settings.selfie_retention_days} วันที่แล้ว ถึงกำหนดลบ: <b>{due === null ? '?' : due >= 1000 ? '1,000+' : due}</b> รูป</p>
            <p className="muted small">ระบบลบให้อัตโนมัติทุกวันเวลา 02:00 น. ปุ่มนี้ใช้เมื่อต้องการลบทันที · ประวัติลงเวลายังอยู่ครบ หน้าประวัติจะแสดง “รูปหมดอายุการจัดเก็บ” แทนรูป และทุกครั้งที่ลบถูกบันทึกไว้ด้านล่าง</p>
            <button className="danger" onClick={purge} disabled={purging || !due}>{purging ? 'กำลังลบ…' : 'ลบเซลฟีที่หมดอายุ'}</button>
          </>
        )}
        <AutoStatus runs={runs} />
        <h2 style={{ marginTop: 16 }}>บันทึกการลบ</h2>
        {runs.length === 0 ? <p className="muted">ยังไม่เคยลบ</p> : (
          <table>
            <thead><tr><th>เวลา</th><th>วิธี</th><th>เก็บ (วัน)</th><th>ลบรูปก่อนวันที่</th><th>ถึงกำหนด</th><th>ลบแล้ว</th><th>รูปที่ไม่ได้ใช้ลงเวลา</th><th>ลบไม่สำเร็จ</th><th>หมายเหตุ</th></tr></thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td>{dateText(r.run_at.slice(0, 10))} {timeText(r.run_at)}</td>
                  <td>{r.trigger === 'cron' ? 'อัตโนมัติ' : 'กดเอง'}</td>
                  <td>{r.retention_days ?? '-'}</td>
                  <td>{r.cutoff_date ? dateText(r.cutoff_date) : '-'}</td>
                  <td>{r.due_count}</td>
                  <td>{r.deleted_count}</td>
                  <td>{r.orphan_deleted}</td>
                  <td className={r.not_deleted ? 'error' : ''}>{r.not_deleted}</td>
                  <td className={r.error ? 'error small' : 'small'}>{r.error ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  )
}

function AutoStatus({ runs }: { runs: PurgeRun[] }) {
  const last = runs.find((r) => r.trigger === 'cron')
  const stale = !last || Date.now() - new Date(last.run_at).getTime() > 2 * 24 * 3600 * 1000
  return (
    <p className={stale || last?.error ? 'error small' : 'ok small'}>
      {last
        ? <>ลบอัตโนมัติครั้งล่าสุด {dateText(last.run_at.slice(0, 10))} {timeText(last.run_at)}{last.error ? ` · ผิดพลาด: ${last.error}` : ' · สำเร็จ'}</>
        : 'ยังไม่มีการลบอัตโนมัติ'}
      {stale && ' · ระบบลบอัตโนมัติไม่ได้ทำงานเกิน 2 วัน ตรวจการตั้งค่า Cron/Edge Function ตามคู่มือ'}
    </p>
  )
}
