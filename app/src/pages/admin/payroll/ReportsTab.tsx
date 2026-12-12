// Monthly reports: SSO month (period 1 / period 2 / month total, checked against the month amount) and
// welfare fund (period / month / year-to-date, employee vs employer, remittance status).
import { useCallback, useEffect, useState } from 'react'
import { loadReports, PAYROLL_STATUS, type FundRemittance } from '../../../lib/payroll/api'
import { fmtBaht, toSatang } from '../../../lib/payroll/money'
import { ssoForPeriod, ssoReportDue, filingBlockers } from '../../../lib/payroll/sso'
import { fundRemitDue } from '../../../lib/payroll/fund'
import { supabase } from '../../../lib/supabase'
import { errorText } from '../../../lib/text'
import { dateText } from '../../../lib/time'
import type { Base } from './PayrollWorkPage'

type Data = Awaited<ReturnType<typeof loadReports>>
const b = (n: number) => fmtBaht(toSatang(n))
function lastMonth(): string {
  const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export function ReportsTab({ base, reloadBase }: { base: Base; reloadBase?: () => Promise<void> }) {
  const [month, setMonth] = useState(lastMonth())
  const [data, setData] = useState<Data | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [rem, setRem] = useState({ remitted_on: '', reference: '', note: '' })
  const [stat, setStat] = useState<Record<string, { month: string; note: string }>>({})
  const [filingNote, setFilingNote] = useState('')
  const [busy, setBusy] = useState(false)
  const m = month + '-01'
  const people = new Map(base.people.map((p) => [p.id, p]))

  const load = useCallback(async () => {
    try { setData(await loadReports(m)) } catch (e) { setMsg({ ok: false, text: errorText(e) }) }
  }, [m])
  useEffect(() => { void load() }, [load])
  if (!data) return <p className="muted">กำลังโหลด…</p>
  const run = async (label: string, f: () => PromiseLike<{ error: unknown }>) => {
    setBusy(true); setMsg(null)
    try { const r = await f(); if (r.error) throw r.error; setMsg({ ok: true, text: label }); await reloadBase?.(); await load() }
    catch (e) { setMsg({ ok: false, text: errorText(e) }) } finally { setBusy(false) }
  }
  const monthPeriods = base.periods.filter((p) => p.company_report_month === m).sort((a, c) => a.start_date.localeCompare(c.start_date))
  const blockers = filingBlockers(monthPeriods)

  // SSO: pivot period 1 / period 2 per employee
  const emps = [...new Set(data.sso.map((r) => r.employee_id))].sort((a, c) => (people.get(a)?.employee_code ?? '').localeCompare(people.get(c)?.employee_code ?? ''))
  const open = data.sso.filter((r) => r.payroll_status === 'draft' || r.payroll_status === 'reviewed')
  // Fund
  const fEmps = [...new Set(data.fund.map((r) => r.employee_id))]
  const yearOf = (e: string, k: 'fund_employee' | 'fund_employer') => data.fundYear.filter((r) => r.employee_id === e).reduce((a, r) => a + r[k], 0)
  const monthTot = (k: 'fund_employee' | 'fund_employer') => data.fund.reduce((a, r) => a + r[k], 0)
  const remit: FundRemittance | undefined = data.remittances.find((r) => r.deduction_month === m)

  return (
    <>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      <section className="card">
        <h2>รายงานเดือน <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></h2>
      </section>

      <section className="card wide">
        <h2>ประกันสังคม เดือนรายงานบริษัท {month}</h2>
        <p className="small">เดือนรายงานบริษัท (company_report_month): งวด 1 = 26 เดือนก่อน–10 · งวด 2 = 11–25 · ส่งบัญชีภายใน <b>{dateText(ssoReportDue(m))}</b> (กำหนดภายในบริษัท)</p>
        <p className="small">เดือนนำส่งตามกฎหมาย (statutory_sso_month) แยกเก็บรายงวด <b>ไม่ตั้งตามเดือนบริษัทอัตโนมัติ</b> ต้องให้บัญชียืนยันทีละงวด วันครบกำหนดนำส่ง สปส. คิดจากเดือนนำส่งที่ยืนยันแล้วเท่านั้น</p>
        <table className="small">
          <thead><tr><th>งวด</th><th>รอบทำงาน</th><th>วันจ่าย</th><th>สถานะงวด</th><th>เดือนนำส่งตามกฎหมาย</th><th>ครบกำหนดนำส่ง สปส.</th><th>บัญชียืนยัน</th></tr></thead>
          <tbody>{monthPeriods.map((p) => {
            const f = stat[p.id] ?? { month: (p.statutory_sso_month ?? p.pay_date ?? p.end_date).slice(0, 7), note: '' }
            return (
              <tr key={p.id}><td>{p.name}</td><td>{dateText(p.start_date)} – {dateText(p.end_date)}</td><td>{p.pay_date ? dateText(p.pay_date) : '—'}</td>
                <td>{PAYROLL_STATUS[p.payroll_status]}</td>
                <td>{p.statutory_sso_month ? <b>{p.statutory_sso_month.slice(0, 7)}</b> : <span className="error">ยังไม่ยืนยัน</span>}</td>
                <td>{p.statutory_remit_due ? dateText(p.statutory_remit_due) : '—'}</td>
                <td>{p.statutory_sso_month ? <span className="small">{p.statutory_sso_note}</span> : data.filing ? '—' : (
                  <span className="row">
                    <input type="month" value={f.month} onChange={(e) => setStat({ ...stat, [p.id]: { ...f, month: e.target.value } })} />
                    <input placeholder="บัญชียืนยันอย่างไร (ผู้ยืนยัน วันที่ อ้างอิง)" value={f.note} onChange={(e) => setStat({ ...stat, [p.id]: { ...f, note: e.target.value } })} />
                    <button className="secondary" disabled={busy || f.note.trim().length < 5} onClick={() => run('บันทึกเดือนนำส่งที่บัญชียืนยันแล้ว',
                      () => supabase.rpc('set_statutory_sso_month', { p_period_id: p.id, p_month: f.month + '-01', p_note: f.note }))}>บันทึก</button>
                  </span>)}</td></tr>)
          })}</tbody>
        </table>
        <h3>ยืนยันรายงานนำส่ง</h3>
        {data.filing ? (
          <p className="ok small">ยืนยันแล้ว {dateText(data.filing.confirmed_at.slice(0, 10))} · เดือนนำส่ง {data.filing.statutory_months.map((x) => x.slice(0, 7)).join(', ')} · {data.filing.note}</p>
        ) : (
          <>
            {blockers.length > 0 && (
              <div className="error small"><b>ยืนยันรายงานนำส่งไม่ได้</b><ul>{blockers.map((x) => <li key={x}>{x}</li>)}</ul></div>
            )}
            <div className="row small">
              <input placeholder="หมายเหตุการยืนยัน" value={filingNote} onChange={(e) => setFilingNote(e.target.value)} />
              <button className="primary" disabled={busy || blockers.length > 0 || filingNote.trim().length < 5}
                onClick={() => run('ยืนยันรายงานนำส่งแล้ว', () => supabase.rpc('confirm_sso_filing', { p_month: m, p_note: filingNote }))}>ยืนยันรายงานนำส่ง</button>
            </div>
          </>
        )}
        {open.length > 0 && <p className="warn small">ยังมีงวดที่ยังไม่ปิด: {[...new Set(open.map((r) => r.period_name))].join(', ')} (ยอดยังเปลี่ยนได้)</p>}
        <table className="small">
          <thead><tr><th>รหัส</th><th>ชื่อ</th><th className="num">ฐานงวด 1</th><th className="num">หักงวด 1</th><th className="num">ฐานงวด 2</th><th className="num">หักงวด 2</th><th className="num">ฐานรวมเดือน</th><th className="num">หักรวมเดือน</th><th className="num">ยอดที่ควรเป็น</th><th>ตรวจ</th></tr></thead>
          <tbody>{emps.map((e) => {
            const rows = data.sso.filter((r) => r.employee_id === e)
            const p1 = rows.filter((r) => r.period_no === 1); const p2 = rows.filter((r) => r.period_no !== 1)
            const s = (xs: typeof rows, k: 'sso_base' | 'sso') => xs.reduce((a, r) => a + r[k], 0)
            const baseM = s(rows, 'sso_base'); const ssoM = s(rows, 'sso')
            const expect = ssoForPeriod({ month: m, thisPeriodBase: toSatang(baseM), prevBase: 0, prevDeducted: 0 }).monthTotal / 100
            const deducts = ssoM > 0
            return (
              <tr key={e}><td>{people.get(e)?.employee_code}</td><td>{people.get(e)?.full_name}</td>
                <td className="num">{b(s(p1, 'sso_base'))}</td><td className="num">{b(s(p1, 'sso'))}</td>
                <td className="num">{b(s(p2, 'sso_base'))}</td><td className="num">{b(s(p2, 'sso'))}</td>
                <td className="num">{b(baseM)}</td><td className="num"><b>{b(ssoM)}</b></td><td className="num">{deducts ? b(expect) : '—'}</td>
                <td className={!deducts || ssoM === expect ? 'ok' : 'error'}>{!deducts ? 'ไม่หัก' : ssoM === expect ? 'ตรง' : ssoM > expect ? 'หักเกิน' : 'หักขาด'}</td></tr>)
          })}</tbody>
        </table>
        <p className="muted small">“ยอดที่ควรเป็น” = ฐานรวมเดือน จำกัด 1,650–เพดาน × 5% ปัดตาม ม.46 ใช้ตรวจ ไม่ได้บังคับให้หักครบ 875 · คนที่ตั้งว่าไม่หักแสดง “ไม่หัก”</p>
      </section>

      <section className="card wide">
        <h2>กองทุนสงเคราะห์ลูกจ้าง เดือนที่หัก {month}</h2>
        <p className="small">เดือนที่หัก = เดือนของวันจ่ายค่าจ้าง (ไม่ใช้รอบเดือนประกันสังคม) · นำส่งภายใน <b>{dateText(fundRemitDue(m))}</b> · ยังปิดการหักจริงจนกว่าบัญชียืนยันฐาน ผู้เข้าข่าย และการปัดเศษ</p>
        <table className="small">
          <thead><tr><th>รหัส</th><th>ชื่อ</th><th>งวด</th><th className="num">ฐาน</th><th className="num">ลูกจ้าง</th><th className="num">นายจ้าง</th><th className="num">ลูกจ้างสะสมปี</th><th className="num">นายจ้างสะสมปี</th></tr></thead>
          <tbody>{fEmps.flatMap((e) => data.fund.filter((r) => r.employee_id === e && (r.fund_employee || r.fund_employer || r.fund_base)).map((r) => (
            <tr key={r.employee_id + r.period_id}><td>{people.get(e)?.employee_code}</td><td>{people.get(e)?.full_name}</td><td>{r.period_name}</td>
              <td className="num">{b(r.fund_base)}</td><td className="num">{b(r.fund_employee)}</td><td className="num">{b(r.fund_employer)}</td>
              <td className="num">{b(yearOf(e, 'fund_employee'))}</td><td className="num">{b(yearOf(e, 'fund_employer'))}</td></tr>)))}
            <tr className="total"><td colSpan={4}>รวมเดือน</td><td className="num">{b(monthTot('fund_employee'))}</td><td className="num">{b(monthTot('fund_employer'))}</td><td colSpan={2} /></tr>
          </tbody>
        </table>
        <h3>สถานะนำส่ง</h3>
        {remit ? (
          <p className={remit.remitted_on ? 'ok small' : 'warn small'}>ลูกจ้าง {b(remit.employee_total)} · นายจ้าง {b(remit.employer_total)} · ครบกำหนด {dateText(remit.due_date)} · {remit.remitted_on ? `นำส่งแล้ว ${dateText(remit.remitted_on)} อ้างอิง ${remit.reference}` : 'ยังไม่นำส่ง'}</p>
        ) : <p className="muted small">ยังไม่ได้บันทึกยอดนำส่งของเดือนนี้</p>}
        <div className="row small">
          {!remit && <button className="secondary" onClick={async () => {
            const r = await supabase.from('fund_remittances').insert({ deduction_month: m, employee_total: monthTot('fund_employee'), employer_total: monthTot('fund_employer') })
            setMsg(r.error ? { ok: false, text: errorText(r.error) } : { ok: true, text: 'บันทึกยอดนำส่งแล้ว' }); await load()
          }}>บันทึกยอดนำส่งเดือนนี้</button>}
          {remit && !remit.remitted_on && <>
            <input type="date" value={rem.remitted_on} onChange={(e) => setRem({ ...rem, remitted_on: e.target.value })} />
            <input placeholder="เลขอ้างอิง" value={rem.reference} onChange={(e) => setRem({ ...rem, reference: e.target.value })} />
            <button className="primary" disabled={!rem.remitted_on || !rem.reference} onClick={async () => {
              const r = await supabase.from('fund_remittances').update({ remitted_on: rem.remitted_on, reference: rem.reference }).eq('id', remit.id)
              setMsg(r.error ? { ok: false, text: errorText(r.error) } : { ok: true, text: 'บันทึกการนำส่งแล้ว' }); await load()
            }}>บันทึกว่านำส่งแล้ว</button></>}
        </div>
        <p className="muted small">ระบบไม่คำนวณดอกผลของกองทุน</p>
      </section>
    </>
  )
}
