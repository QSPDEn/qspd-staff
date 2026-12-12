// เบี้ยขยัน: evaluation by round (two periods), streak, tier, amount, pay date, reasons, history and day statuses.
import { Fragment, useCallback, useEffect, useState } from 'react'
import { loadDiligence, type DiligenceResult } from '../../../lib/payroll/api'
import { RESULT_LABEL, diligencePayDate, diligenceSlipNote, roundDates, type DayStatus } from '../../../lib/payroll/diligence'
import { supabase } from '../../../lib/supabase'
import { errorText } from '../../../lib/text'
import { dateText } from '../../../lib/time'
import type { Base } from './PayrollWorkPage'

const DAY_LABEL: Record<DayStatus, string> = {
  worked: 'มาทำงาน', absent: 'ขาดงาน (HR ยืนยัน)', leave: 'ลา', holiday: 'วันหยุด', rest_day: 'วันหยุดประจำสัปดาห์',
  forgot_scan: 'ลืมสแกน (มาทำงาน)', pending_fix: 'รอแก้ไขเวลา',
}
const P_LABEL: Record<string, string> = { pass: 'ผ่าน', absent: 'ขาดงาน', pending: 'รอตรวจ' }
type DayRow = { id: string; employee_id: string; work_date: string; status: DayStatus; leave_type: string | null; note: string | null }

function thisRound(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export function DiligenceTab({ base }: { base: Base }) {
  const [round, setRound] = useState(thisRound())
  const [results, setResults] = useState<DiligenceResult[]>([])
  const [days, setDays] = useState<DayRow[]>([])
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [form, setForm] = useState({ employee_id: '', from: '', to: '', status: 'absent' as DayStatus, leave_type: '', note: '' })
  const [ack, setAck] = useState('')
  const r = roundDates(round)
  const pay = diligencePayDate(r.round, base.periods)
  const people = new Map(base.people.map((p) => [p.id, p]))
  const eligible = base.profiles.filter((p) => p.pay_group !== 'security_guard' && people.get(p.employee_id)?.active)

  const load = useCallback(async () => {
    try {
      const [res, d] = await Promise.all([
        loadDiligence(r.round),
        supabase.from('day_statuses').select('*').gte('work_date', r.p1From).lte('work_date', r.p2To).neq('status', 'worked').order('work_date'),
      ])
      setResults(res)
      if (d.error) throw d.error
      setDays((d.data ?? []) as DayRow[])
    } catch (e) { setMsg({ ok: false, text: errorText(e) }) }
  }, [r.round, r.p1From, r.p2To])
  useEffect(() => { void load() }, [load])

  const evaluate = async (ids: string[]) => {
    setBusy(true); setMsg(null)
    const errs: string[] = []
    for (const id of ids) {
      const x = await supabase.rpc('evaluate_diligence', { p_employee_id: id, p_round_month: r.round })
      if (x.error) errs.push(`${people.get(id)?.employee_code}: ${errorText(x.error)}`)
    }
    setBusy(false)
    setMsg(errs.length ? { ok: false, text: errs.join(' · ') } : { ok: true, text: `ประเมินรอบ ${round} แล้ว` })
    await load()
  }
  const saveDays = async () => {
    if (!form.employee_id || !form.from) return
    const rows: Omit<DayRow, 'id'>[] = []
    for (let d = new Date(form.from + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= (form.to || form.from); d.setUTCDate(d.getUTCDate() + 1)) {
      rows.push({ employee_id: form.employee_id, work_date: d.toISOString().slice(0, 10), status: form.status,
        leave_type: form.status === 'leave' ? form.leave_type || 'ไม่ระบุ' : null, note: form.note || null })
    }
    const x = await supabase.from('day_statuses').upsert(rows, { onConflict: 'employee_id,work_date' })
    setMsg(x.error ? { ok: false, text: errorText(x.error) } : { ok: true, text: `บันทึกสถานะ ${rows.length} วัน` })
    await load()
  }

  const current = results.filter((x) => x.status === 'current')
  return (
    <>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      <section className="card">
        <h2>เบี้ยขยันรอบ <input type="month" value={round} onChange={(e) => setRound(e.target.value)} /></h2>
        <p className="small">งวดที่ 1: {dateText(r.p1From)} – {dateText(r.p1To)} · งวดที่ 2: {dateText(r.p2From)} – {dateText(r.p2To)} · รอบประเมินสิ้นสุด {dateText(r.p2To)}</p>
        <p className="small"><b>วันจ่ายจริง: {dateText(pay.date)}</b> {pay.actual ? `(พร้อมงวด ${pay.periodName})` : '(กำหนดการ: ยังไม่ได้สร้างงวดที่สิ้นสุดวันที่ 25 ระบบจะใช้วันจ่ายของงวดนั้นเมื่อสร้างแล้ว)'}
          · ข้อความในสลิป: “{diligenceSlipNote(r.round, pay.date)}”</p>
        <p className="muted small">ผ่าน = ไม่มีวันที่ HR ยืนยันว่าขาดงานทั้ง 2 งวด · ไม่มีสแกนไม่ถือว่าขาด · ข้อมูลยังไม่ครบ = “รอตรวจสิทธิ” ไม่ตัดและไม่รีเซ็ต · มาสายและประเภทลายังไม่ใช้ตัดสิทธิ · อัตรา {base.diligenceRule ?? '500 / 750 / 1,000'}</p>
        <button className="primary" disabled={busy} onClick={() => evaluate(eligible.map((p) => p.employee_id))}>ประเมินทุกคน</button>
      </section>

      <section className="card wide">
        <table>
          <thead><tr><th>รหัส</th><th>ชื่อ</th><th>งวด 1</th><th>งวด 2</th><th>ผล</th><th>ติดต่อกัน</th><th className="num">ยอด</th><th>จ่ายวันที่</th><th /></tr></thead>
          <tbody>
            {eligible.map((p) => {
              const x = current.find((c) => c.employee_id === p.employee_id)
              const hist = results.filter((c) => c.employee_id === p.employee_id && c.status === 'superseded')
              return (
                <Fragment key={p.employee_id}>
                  <tr>
                    <td>{people.get(p.employee_id)?.employee_code}</td><td>{people.get(p.employee_id)?.full_name}</td>
                    <td>{x ? P_LABEL[x.period1_status] : '—'}</td><td>{x ? P_LABEL[x.period2_status] : '—'}</td>
                    <td className={x?.result === 'pass' ? 'ok' : x?.result === 'fail' ? 'error' : 'warn'}>{x ? RESULT_LABEL[x.result] : 'ยังไม่ประเมิน'}{x?.needs_review ? ' · ต้องตรวจ' : ''}</td>
                    <td>{x?.streak_after ?? '—'}{x?.streak_before !== null && x?.streak_before !== undefined ? ` (ก่อนหน้า ${x.streak_before})` : ''}</td>
                    <td className="num">{x?.amount !== null && x?.amount !== undefined ? Number(x.amount).toLocaleString('th-TH') : '—'}</td>
                    <td>{dateText(pay.date)}{pay.actual ? '' : ' (กำหนด)'}</td>
                    <td><button className="link" onClick={() => setOpen(open === p.employee_id ? null : p.employee_id)}>เหตุผล</button>
                      <button className="link" disabled={busy} onClick={() => evaluate([p.employee_id])}>ประเมินใหม่</button></td>
                  </tr>
                  {open === p.employee_id && (
                    <tr><td colSpan={9} className="small">
                      {x ? <pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(x.reasons, null, 1)}</pre> : null}
                      {x?.note && <p>{x.note}</p>}
                      {days.filter((d) => d.employee_id === p.employee_id).map((d) => <div key={d.id}>{dateText(d.work_date)} {DAY_LABEL[d.status]}{d.leave_type ? ` (${d.leave_type})` : ''}{d.note ? ` · ${d.note}` : ''}</div>)}
                      {hist.length > 0 && <p className="muted">ประวัติผลเดิม: {hist.map((h) => `${RESULT_LABEL[h.result]} ${h.amount ?? '—'} (${h.created_at.slice(0, 10)})`).join(' · ')}</p>}
                      {x?.needs_review && (
                        <div className="row"><input placeholder="ผลการตรวจ เช่น ปรับในงวดถัดไป" value={ack} onChange={(e) => setAck(e.target.value)} />
                          <button className="secondary" onClick={async () => { const y = await supabase.rpc('ack_diligence_review', { p_result_id: x.id, p_note: ack }); setMsg(y.error ? { ok: false, text: errorText(y.error) } : { ok: true, text: 'บันทึกผลการตรวจแล้ว' }); await load() }}>ตรวจแล้ว</button></div>
                      )}
                    </td></tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
        <p className="muted small">รปภ. ไม่อยู่ในรายการ (ยังไม่คิดเบี้ยขยันอัตโนมัติจนกว่าจะยืนยันสิทธิ) · แก้ผลย้อนหลังระบบเก็บผลเดิมไว้ และถ้าจำนวนรอบเปลี่ยนจะเตือนรอบถัดไป งวดที่ปิดแล้วไม่ถูกแก้อัตโนมัติ</p>
      </section>

      <section className="card">
        <h2>สถานะรายวัน (HR ยืนยัน)</h2>
        <div className="row">
          <select value={form.employee_id} onChange={(e) => setForm({ ...form, employee_id: e.target.value })}>
            <option value="">— พนักงาน —</option>
            {eligible.map((p) => <option key={p.employee_id} value={p.employee_id}>{people.get(p.employee_id)?.employee_code} {people.get(p.employee_id)?.full_name}</option>)}
          </select>
          <input type="date" value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value })} />
          <input type="date" value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })} />
          <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as DayStatus })}>
            {Object.entries(DAY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          {form.status === 'leave' && <input placeholder="ประเภทลา" value={form.leave_type} onChange={(e) => setForm({ ...form, leave_type: e.target.value })} />}
          <input placeholder="หมายเหตุ" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          <button className="primary" onClick={saveDays}>บันทึก</button>
        </div>
        <p className="muted small">วันทำงานที่ไม่มีสถานะ = รอตรวจ (ไม่ใช่ขาดงาน) · วันหยุดประจำสัปดาห์ตามตั้งค่ารายคนไม่ต้องกรอก</p>
      </section>
    </>
  )
}
