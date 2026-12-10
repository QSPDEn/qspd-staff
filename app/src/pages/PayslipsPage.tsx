import { useEffect, useState } from 'react'
import { useAuth } from '../auth/AuthContext'
import { baht, DEDUCTIONS, INCOME, type PayPeriod, type Payslip } from '../lib/payslip'
import { supabase } from '../lib/supabase'
import { errorText } from '../lib/text'
import { dateText } from '../lib/time'

/** Employees see only their own slips in published periods (enforced by RLS and storage policies). */
export function PayslipsPage() {
  const { employee } = useAuth()
  const [periods, setPeriods] = useState<PayPeriod[]>([])
  const [slips, setSlips] = useState<Payslip[]>([])
  const [periodId, setPeriodId] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!employee) return
    ;(async () => {
      const [p, s] = await Promise.all([
        supabase.from('pay_periods').select('*').eq('status', 'published').order('end_date', { ascending: false }),
        supabase.from('payslips').select('*').eq('employee_id', employee.id),
      ])
      if (p.error || s.error) return setError(errorText(p.error ?? s.error))
      const ps = (p.data ?? []) as PayPeriod[]
      setPeriods(ps)
      setSlips((s.data ?? []) as Payslip[])
      if (ps[0]) setPeriodId(ps[0].id)
    })()
  }, [employee])

  const period = periods.find((p) => p.id === periodId)
  const slip = slips.find((s) => s.period_id === periodId)

  async function downloadPdf() {
    if (!slip?.pdf_path || !period) return
    const { data, error } = await supabase.storage.from('staff-payroll')
      .createSignedUrl(slip.pdf_path, 120, { download: `payslip-${employee?.employee_code ?? ''}-${period.start_date}_${period.end_date}.pdf` })
    if (error) return setError(errorText(error))
    window.location.href = data.signedUrl
  }

  return (
    <main>
      <h1>สลิปเงินเดือน</h1>
      {error && <p className="error">{error}</p>}
      {periods.length === 0 ? <p className="muted card">ยังไม่มีสลิปที่เผยแพร่</p> : (
        <select value={periodId} onChange={(e) => setPeriodId(e.target.value)}>
          {periods.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      )}
      {period && slip && (
        <section className="card" style={{ marginTop: 12 }}>
          <p className="muted small">{dateText(period.start_date)} – {dateText(period.end_date)} · จ่ายวันที่ {period.pay_date ? dateText(period.pay_date) : '-'}
            {slip.revision > 0 && <span className="warn"> · ฉบับแก้ไขครั้งที่ {slip.revision}</span>}</p>
          {(slip.work_days !== null || slip.ot_hours !== null) && (
            <p className="small">{slip.work_days !== null && `วันทำงาน ${slip.work_days} วัน`} {slip.ot_hours !== null && `· OT ${slip.ot_hours} ชั่วโมง`}</p>
          )}
          <table className="slip">
            <tbody>
              <tr><th colSpan={2}>รายได้</th></tr>
              {INCOME.map((f) => <tr key={f.key}><td>{f.label}</td><td className="num">{baht(slip[f.key as keyof Payslip] as number)}</td></tr>)}
              <tr className="total"><td>รวมรายได้</td><td className="num">{baht(slip.total_income)}</td></tr>
              <tr><th colSpan={2}>รายการหัก</th></tr>
              {DEDUCTIONS.map((f) => <tr key={f.key}><td>{f.label}{f.key === 'other_deduction' && slip.other_deduction_note ? ` (${slip.other_deduction_note})` : ''}</td><td className="num">{baht(slip[f.key as keyof Payslip] as number)}</td></tr>)}
              <tr className="total"><td>รวมรายการหัก</td><td className="num">{baht(slip.total_deduction)}</td></tr>
              <tr className="net"><td>รับสุทธิ</td><td className="num">{baht(slip.net_pay)} บาท</td></tr>
            </tbody>
          </table>
          {slip.note && <p className="small">หมายเหตุ: {slip.note}</p>}
          {slip.pdf_path
            ? <button className="primary" onClick={downloadPdf}>ดาวน์โหลด PDF</button>
            : <p className="muted small">กำลังเตรียม PDF ฉบับแก้ไข</p>}
        </section>
      )}
    </main>
  )
}
