// One-page payroll worksheet: list of people for the period + side panel to enter units, check suggestions,
// add manual / register lines, and see previous period / this period / month / YTD.
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import {
  loadPeriod, loadRegisters, loadDiligence, loadIssues, loadScanDays, loadScanProposals, rateOn, PAYROLL_STATUS,
  type DiligenceResult, type PeriodIssue, type InputRow, type LineRow, type Payment, type Period, type SsoContext, type Ytd,
} from '../../../lib/payroll/api'
import { fmtBaht, toSatang } from '../../../lib/payroll/money'
import { diligencePayDate, diligenceSlipNote, roundDates, roundPaidBy, RESULT_LABEL } from '../../../lib/payroll/diligence'
import { companySsoMonth } from '../../../lib/payroll/sso'
import { applySummary, fieldOrigin, minutesText, scanChanged, OUTCOME_LABEL, PENDING, SCAN_FIELDS, type ApplyResult, type ScanDay, type ScanField, type ScanProposal } from '../../../lib/payroll/scanBridge'
import { EMPTY_INPUTS, manualReviewMissing, suggestFund, suggestLines, suggestSso, totals, type Inputs, type SuggestedLine } from '../../../lib/payroll/worksheet'
import { supabase } from '../../../lib/supabase'
import { errorText } from '../../../lib/text'
import { dateText } from '../../../lib/time'
import type { Base } from './PayrollWorkPage'

type Draft = { item_code: string; source: 'calc' | 'manual' | 'register'; formula_code: string | null; quantity: number | null; rate: number | null; amount: string; register_id: string | null; note: string
  suggested_amount: string | null; suggested_formula: string | null; review_reason: string; evidence_ref: string; reviewed_at: string | null; reviewed_by: string | null }
const NO_REVIEW = { suggested_amount: null, suggested_formula: null, review_reason: '', evidence_ref: '', reviewed_at: null, reviewed_by: null }
const reviewMissing = manualReviewMissing
type PeriodData = Awaited<ReturnType<typeof loadPeriod>>
type Regs = Awaited<ReturnType<typeof loadRegisters>>

const baht = (n: number) => fmtBaht(toSatang(n))
const INPUT_LABEL: [keyof Inputs, string][] = [
  ['days_worked', 'วันมาทำงาน'], ['holiday_worked_days', 'วันทำงานวันหยุด (นับเบี้ยเลี้ยง/ค่าทักษะ)'], ['paid_holiday_days', 'วันหยุดที่ได้ค่าจ้าง'], ['paid_leave_days', 'วันลาที่ได้ค่าจ้าง'],
  ['unpaid_days', 'วันลา/ขาดไม่รับค่าจ้าง (รายวัน)'], ['unpaid_leave_hours', 'ชม.ลาไม่รับค่าจ้างที่อนุมัติ (รายเดือน)'], ['ot_hours', 'ชม. OT วันทำงาน'], ['holiday_work_hours', 'ชม. ทำงานวันหยุด'],
  ['holiday_ot_hours', 'ชม. OT วันหยุด'],
]

export function WorksheetTab({ base, period, reloadBase }: { base: Base; period: Period; reloadBase: () => Promise<void> }) {
  const [data, setData] = useState<PeriodData | null>(null)
  const [regs, setRegs] = useState<Regs | null>(null)
  const [dil, setDil] = useState<DiligenceResult[]>([])
  const [issues, setIssues] = useState<PeriodIssue[] | null>(null)
  const [scan, setScan] = useState<Map<string, ScanProposal>>(new Map())
  const [sel, setSel] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [reason, setReason] = useState('')

  const itemMap = useMemo(() => new Map(base.items.map((i) => [i.code, i])), [base.items])
  const people = useMemo(() => new Map(base.people.map((p) => [p.id, p])), [base.people])
  const profiles = useMemo(() => new Map(base.profiles.map((p) => [p.employee_id, p])), [base.profiles])
  const formulas = useMemo(() => Object.fromEntries(base.formulas.map((f) => [f.code, f.status])), [base.formulas])
  const round = roundPaidBy(period.end_date)

  const reload = useCallback(async () => {
    try {
      const [d, r, g, iss, sc] = await Promise.all([loadPeriod(period), loadRegisters(), round ? loadDiligence(round) : Promise.resolve([]), loadIssues(period.id), loadScanProposals(period.id)])
      setData(d); setRegs(r); setDil(g.filter((x) => x.status === 'current')); setIssues(iss); setScan(sc)
    } catch (e) { setMsg({ ok: false, text: errorText(e) }) }
  }, [period, round])
  useEffect(() => { void reload() }, [reload])

  const run = async (label: string | ((data: unknown) => string), f: () => PromiseLike<{ error: unknown; data?: unknown } | void>) => {
    setBusy(true); setMsg(null)
    try {
      const r = await f()
      if (r && r.error) throw r.error
      setMsg({ ok: true, text: typeof label === 'string' ? label : label(r ? r.data : null) })
      await reloadBase(); await reload()
    } catch (e) { setMsg({ ok: false, text: errorText(e) }) } finally { setBusy(false) }
  }

  if (!data || !regs) return <p className="muted">กำลังโหลด…</p>

  const linesBy = new Map<string, LineRow[]>()
  for (const l of data.lines) linesBy.set(l.employee_id, [...(linesBy.get(l.employee_id) ?? []), l])
  const payBy = new Map<string, Payment>(data.payments.filter((p) => p.status === 'paid').map((p) => [p.employee_id, p]))
  const roster = base.profiles
    .filter((p) => people.get(p.employee_id)?.active || linesBy.has(p.employee_id))
    .map((p) => p.employee_id)
    .sort((a, b) => (people.get(a)?.employee_code ?? '').localeCompare(people.get(b)?.employee_code ?? ''))
  const noProfile = base.people.filter((p) => p.active && !profiles.has(p.id))
  const editable = period.payroll_status === 'draft'
  const inputBy = new Map(data.inputs.map((i) => [i.employee_id, i]))
  const scanPeople = [...scan.values()].filter((x) => x.scan_rows > 0).length
  const scanPending = [...scan.entries()].filter(([e, x]) => profiles.get(e)?.pay_group !== 'security_guard' && x.scan_rows > 0)
    .reduce((a, [, x]) => a + x.pending_days, 0)
  const holidays = [...scan.values()][0]?.company_holidays ?? 0
  const sum = (emp: string) => totals((linesBy.get(emp) ?? []).map((l) => ({ item_code: l.item_code, amount: toSatang(l.amount) })), itemMap)
  const grand = roster.reduce((t, e) => { const s = sum(e); return { inc: t.inc + s.income, ded: t.ded + s.deduction, net: t.net + s.net } }, { inc: 0, ded: 0, net: 0 })

  return (
    <>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      <section className="card">
        <h2>{period.name} <span className="small warn">{PAYROLL_STATUS[period.payroll_status]}</span></h2>
        <p className="muted small">รอบทำงาน {dateText(period.start_date)} – {dateText(period.end_date)} · วันที่จ่าย {period.pay_date ? dateText(period.pay_date) : '—'}</p>
        {round ? (
          <p className="small">งวดนี้จ่ายเบี้ยขยันรอบ {dateText(roundDates(round).p1From)} – {dateText(roundDates(round).p2To)} · <b>วันจ่ายจริง {dateText(diligencePayDate(round, [period]).date)}</b>
            <span className="muted"> · สลิปแสดง “{diligenceSlipNote(round, diligencePayDate(round, [period]).date)}”</span></p>
        ) : <p className="muted small">งวดนี้ไม่จ่ายเบี้ยขยัน (จ่ายเฉพาะงวดที่สิ้นสุดวันที่ 25)</p>}
        <table className="small">
          <tbody>
            <tr><th>เดือนรายงานบริษัท</th>
              <td><b>{(period.company_report_month ?? companySsoMonth(period.end_date)).slice(0, 7)}</b> (รอบ 26–10 + 11–25 = เดือนที่งวดสิ้นสุด) · ส่งบัญชีภายใน {period.company_report_due ? dateText(period.company_report_due) : '—'}
                <label className="check"><input type="checkbox" checked={period.company_report_month_confirmed} disabled={!editable || busy}
                  onChange={(e) => run(e.target.checked ? 'ยืนยันเดือนรายงานบริษัทแล้ว' : 'ยกเลิกการยืนยัน', () => supabase.rpc('set_company_report_month', { p_period_id: period.id, p_month: period.company_report_month ?? companySsoMonth(period.end_date), p_confirmed: e.target.checked }))} />
                  ยืนยันเดือนรายงานบริษัท</label></td></tr>
            <tr><th>เดือนนำส่งตามกฎหมาย</th>
              <td>{period.statutory_sso_month
                ? <><b>{period.statutory_sso_month.slice(0, 7)}</b> · ครบกำหนดนำส่ง สปส. {period.statutory_remit_due ? dateText(period.statutory_remit_due) : '—'} · {period.statutory_sso_note}</>
                : <span className="error">ยังไม่ยืนยัน (บัญชีต้องยืนยันในแท็บรายงาน) · ไม่ตั้งตามเดือนบริษัทอัตโนมัติ · ยืนยันรายงานนำส่งไม่ได้จนกว่าจะยืนยัน</span>}</td></tr>
          </tbody>
        </table>
        <p className="muted small">ระบบเก็บรอบทำงาน วันจ่าย เดือนรายงานบริษัท เดือนนำส่งตามกฎหมาย และวันครบกำหนดแยกกัน หักเฉพาะส่วนที่ยังไม่ได้หักในเดือนรายงานเดียวกัน (ไม่ถือว่าทุกคนต้องหักครบ 875)</p>
      </section>

      <section className="card">
        <h2>ข้อมูลสแกนนิ้ว</h2>
        {scanPeople === 0 ? <p className="muted small">ยังไม่มีข้อมูลสแกนที่นำเข้าในช่วงงวดนี้ (นำเข้าที่เมนู “สแกนนิ้ว”)</p> : (
          <p className="small">มีข้อมูลสแกน {scanPeople} คน · วันรอตรวจ (สแกนไม่ครบ/ไม่มีสแกน/ข้อมูลขัดแย้ง) รวม {scanPending} วัน · วันหยุดบริษัทในงวด {holidays} วัน</p>
        )}
        <p className="muted small">“ดึงจากสแกน” เติม วันมาทำงาน, ชม. OT (ตามช่อง “นับ OT” ของเครื่อง), ชม. ทำงานวันหยุด และ OT วันหยุด เป็นค่าร่างที่แก้ได้ทุกช่อง ·
          ช่องที่ HR แก้แล้วจะไม่ถูกทับ · ไม่มีสแกนหรือ “ขาด”=Y ไม่ใช่ขาดงานและไม่หักเงิน · สายแสดงอย่างเดียว ไม่หักเงิน · รปภ. ไม่เติมให้อัตโนมัติ ·
          ตั้งวันหยุดบริษัทที่แท็บตั้งค่า</p>
        {editable && (
          <div className="row">
            <button className="primary" disabled={busy || scanPeople === 0} onClick={() => run((d) => applySummary(d as ApplyResult),
              () => supabase.rpc('apply_scan_to_payroll', { p_period_id: period.id }))}>ดึงจากสแกน (ทุกคน)</button>
            <button className="secondary" disabled={busy || scanPeople === 0} onClick={() => run((d) => `บันทึกสถานะ “มาทำงาน” จากสแกน ${(d as { rows: number }).rows} วัน (ไม่แตะวันที่ HR บันทึกไว้แล้ว)`,
              () => supabase.rpc('mark_scanned_days_worked', { p_period_id: period.id }))}>บันทึกวันที่สแกนครบเป็น “มาทำงาน”</button>
          </div>
        )}
      </section>

      {noProfile.length > 0 && <p className="warn card small">ยังไม่ตั้งค่าผู้รับเงิน {noProfile.length} คน: {noProfile.map((p) => p.employee_code).join(', ')} (ไปที่แท็บตั้งค่า)</p>}

      <div className="sheet">
        <div className="wide">
          <table>
            <thead><tr><th>รหัส</th><th>ชื่อ</th><th>กลุ่ม</th><th className="num">รายได้</th><th className="num">หัก</th><th className="num">สุทธิ</th><th>สแกน</th><th>สถานะ</th></tr></thead>
            <tbody>
              {roster.map((e) => {
                const p = people.get(e); const pr = profiles.get(e)!; const s = sum(e); const pay = payBy.get(e)
                return (
                  <tr key={e} className={sel === e ? 'selected' : ''} onClick={() => setSel(e)} style={{ cursor: 'pointer' }}>
                    <td>{p?.employee_code}</td><td>{p?.full_name}</td>
                    <td>{pr.pay_group === 'security_guard' ? <span className="warn small">รปภ. รอตรวจสูตรเฉพาะ</span> : pr.pay_basis === 'monthly' ? 'รายเดือน' : pr.pay_basis === 'daily' ? 'รายวัน' : 'กรอกเอง'}</td>
                    <td className="num">{fmtBaht(s.income)}</td><td className="num">{fmtBaht(s.deduction)}</td>
                    <td className={'num' + (s.net < 0 ? ' error' : '')}><b>{fmtBaht(s.net)}</b></td>
                    <td className="small"><ScanCell now={scan.get(e)} saved={inputBy.get(e)} guard={pr.pay_group === 'security_guard'} /></td>
                    <td className="small">{pay ? `จ่ายแล้ว ${dateText(pay.paid_on)}` : linesBy.has(e) ? 'มีรายการ' : '—'}</td>
                  </tr>
                )
              })}
              <tr className="total"><td colSpan={3}>รวม {roster.length} คน</td><td className="num">{fmtBaht(grand.inc)}</td><td className="num">{fmtBaht(grand.ded)}</td><td className="num">{fmtBaht(grand.net)}</td><td /><td /></tr>
            </tbody>
          </table>
        </div>
        {sel && profiles.get(sel) && (
          <EmployeePanel key={sel + period.id + data.lines.length + (inputBy.get(sel)?.updated_at ?? '')} empId={sel} scanNow={scan.get(sel) ?? null} base={base} period={period} data={data} regs={regs}
            dil={dil.find((d) => d.employee_id === sel) ?? null} formulas={formulas} itemMap={itemMap} editable={editable}
            onSaved={async (t) => { setMsg({ ok: true, text: t }); await reload() }} onError={(t) => setMsg({ ok: false, text: t })} />
        )}
      </div>

      <section className="card">
        <h2>ผลตรวจงวด</h2>
        {issues === null ? <p className="muted small">กำลังตรวจ…</p> : issues.length === 0 ? (
          <p className="ok">ตรวจครบแล้ว: ไม่มีข้อมูลจำเป็นค้าง</p>
        ) : (
          <div className="error small"><b>ยังตรวจไม่ครบ ({issues.length} รายการ)</b> · ยืนยัน “ตรวจแล้ว” ไม่ได้จนกว่าจะแก้ครบ
            <ul>{issues.map((x, i) => <li key={i}>{x.employee_code ? `${x.employee_code}: ` : ''}{x.message}</li>)}</ul></div>
        )}
      </section>

      <section className="card">
        <h2>ขั้นตอนงวด</h2>
        <p className="muted small">ร่าง → ตรวจแล้ว → ปิดงวด (สร้างสลิปฉบับร่างในหน้า “สลิป” เพื่อตรวจ PDF และเผยแพร่ตามเดิม) → ยืนยันจ่ายรายคน (ตัดหนี้เงินกู้/เงินเบิก/ค่าขนมตอนนี้เท่านั้น)</p>
        <div className="row">
          {period.payroll_status === 'draft' && <button className="primary" disabled={busy || !issues || issues.length > 0} onClick={() => run('ยืนยันตรวจแล้ว', () => supabase.rpc('set_payroll_status', { p_period_id: period.id, p_status: 'reviewed' }))}>ยืนยันตรวจแล้ว</button>}
          {period.payroll_status === 'reviewed' && <button className="primary" disabled={busy} onClick={() => run('ปิดงวดแล้ว สลิปฉบับร่างพร้อมตรวจในหน้า “สลิป”', () => supabase.rpc('close_payroll_period', { p_period_id: period.id, p_reason: reason || null }))}>ปิดงวด → สร้างสลิปฉบับร่าง</button>}
          {(period.payroll_status === 'reviewed' || period.payroll_status === 'closed') && (
            <>
              <input placeholder="เหตุผลที่ย้อนเป็นร่าง / เหตุผลแก้งวดที่เผยแพร่แล้ว" value={reason} onChange={(e) => setReason(e.target.value)} />
              <button className="secondary" disabled={busy} onClick={() => run('ย้อนเป็นร่างแล้ว', () => supabase.rpc('set_payroll_status', { p_period_id: period.id, p_status: 'draft', p_note: reason }))}>ย้อนเป็นร่าง</button>
            </>
          )}
        </div>
      </section>

      {(period.payroll_status === 'closed' || period.payroll_status === 'paid') && (
        <PaymentSection period={period} roster={roster} people={people} sum={sum} payments={data.payments} busy={busy} run={run} />
      )}
    </>
  )
}

function PaymentSection({ period, roster, people, sum, payments, busy, run }: {
  period: Period; roster: string[]; people: Map<string, { employee_code: string; full_name: string }>
  sum: (e: string) => { net: number }; payments: Payment[]; busy: boolean
  run: (label: string, f: () => PromiseLike<{ error: unknown } | void>) => Promise<void>
}) {
  const [form, setForm] = useState<Record<string, { amount: string; method: 'transfer' | 'cash'; ref: string; date: string; diff: string }>>({})
  const [why, setWhy] = useState('')
  const f = (e: string) => form[e] ?? { amount: (sum(e).net / 100).toFixed(2), method: 'transfer' as const, ref: '', date: period.pay_date ?? '', diff: '' }
  const set = (e: string, v: Partial<ReturnType<typeof f>>) => setForm({ ...form, [e]: { ...f(e), ...v } })
  return (
    <section className="card">
      <h2>ยืนยันจ่าย</h2>
      <p className="muted small">ยอดจ่ายไม่ปัดเศษสตางค์ทิ้ง ถ้าจ่ายไม่เท่ารับสุทธิต้องบันทึกวิธีติดตามส่วนต่าง · ยกเลิกการจ่ายจะสร้างรายการกลับหนี้ ไม่ลบประวัติ</p>
      <table>
        <thead><tr><th>รหัส</th><th>ชื่อ</th><th className="num">รับสุทธิ</th><th>ยอดจ่าย</th><th>วิธี</th><th>อ้างอิง</th><th>วันที่</th><th>ส่วนต่าง</th><th /></tr></thead>
        <tbody>
          {roster.filter((e) => sum(e).net !== 0 || payments.some((p) => p.employee_id === e)).map((e) => {
            const paid = payments.find((p) => p.employee_id === e && p.status === 'paid')
            const v = f(e)
            return (
              <tr key={e}>
                <td>{people.get(e)?.employee_code}</td><td>{people.get(e)?.full_name}</td><td className="num">{fmtBaht(sum(e).net)}</td>
                {paid ? (
                  <>
                    <td className="num">{baht(paid.paid_amount)}</td><td>{paid.method === 'cash' ? 'เงินสด' : 'โอน'}</td><td>{paid.reference ?? '—'}</td>
                    <td>{dateText(paid.paid_on)}</td><td className="small">{paid.difference ? `${baht(paid.difference)} · ${paid.difference_note ?? ''}` : '—'}</td>
                    <td><button className="secondary" disabled={busy || why.trim().length < 5} onClick={() => run('ยกเลิกการจ่ายแล้ว (กลับรายการหนี้)', () => supabase.rpc('reverse_payroll_payment', { p_payment_id: paid.id, p_reason: why }))}>ยกเลิกการจ่าย</button></td>
                  </>
                ) : (
                  <>
                    <td><input inputMode="decimal" value={v.amount} onChange={(x) => set(e, { amount: x.target.value })} style={{ width: 110 }} /></td>
                    <td><select value={v.method} onChange={(x) => set(e, { method: x.target.value as 'transfer' | 'cash' })}><option value="transfer">โอน</option><option value="cash">เงินสด</option></select></td>
                    <td><input value={v.ref} onChange={(x) => set(e, { ref: x.target.value })} style={{ width: 110 }} /></td>
                    <td><input type="date" value={v.date} onChange={(x) => set(e, { date: x.target.value })} /></td>
                    <td><input placeholder="ถ้ายอดไม่ตรง" value={v.diff} onChange={(x) => set(e, { diff: x.target.value })} style={{ width: 140 }} /></td>
                    <td><button className="primary" disabled={busy || !v.date} onClick={() => run('ยืนยันจ่ายแล้ว', () => supabase.rpc('confirm_payroll_payment', {
                      p_period_id: period.id, p_employee_id: e, p_paid_amount: Number(v.amount.replace(/,/g, '')), p_method: v.method,
                      p_reference: v.ref, p_paid_on: v.date, p_difference_note: v.diff || null }))}>ยืนยันจ่าย</button></td>
                  </>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
      <label>เหตุผลยกเลิกการจ่าย (อย่างน้อย 5 ตัวอักษร)<input value={why} onChange={(e) => setWhy(e.target.value)} /></label>
    </section>
  )
}

function EmployeePanel({ empId, scanNow, base, period, data, regs, dil, formulas, itemMap, editable, onSaved, onError }: {
  empId: string; scanNow: ScanProposal | null; base: Base; period: Period; data: PeriodData; regs: Regs; dil: DiligenceResult | null
  formulas: Record<string, 'enabled' | 'needs_confirmation' | 'pending'>; itemMap: Map<string, Base['items'][number]>
  editable: boolean; onSaved: (t: string) => Promise<void>; onError: (t: string) => void
}) {
  const person = base.people.find((p) => p.id === empId)!
  const profile = base.profiles.find((p) => p.employee_id === empId)!
  const rate = rateOn(base.rates, empId, period.end_date)
  const saved = data.inputs.find((i) => i.employee_id === empId) as InputRow | undefined
  const [inp, setInp] = useState<Inputs>(saved ? { ...EMPTY_INPUTS, ...pick(saved) } : EMPTY_INPUTS)
  const [checked, setChecked] = useState(saved?.attendance_checked ?? false)
  const [lines, setLines] = useState<Draft[]>(data.lines.filter((l) => l.employee_id === empId).map((l) => ({
    item_code: l.item_code, source: l.source, formula_code: l.formula_code, quantity: l.quantity, rate: l.rate,
    amount: String(l.amount), register_id: l.register_id, note: l.note ?? '',
    suggested_amount: l.suggested_amount === null ? null : String(l.suggested_amount), suggested_formula: l.suggested_formula,
    review_reason: l.review_reason ?? '', evidence_ref: l.evidence_ref ?? '', reviewed_at: l.reviewed_at, reviewed_by: l.reviewed_by })))
  const [busy, setBusy] = useState(false)
  const isGuard = profile.pay_group === 'security_guard'

  const ctxSso = data.sso.find((s) => s.employee_id === empId) as SsoContext | undefined
  const w2 = base.formulas.find((f) => f.code === 'W2')
  const rest = profile.rest_weekdays ?? [base.restDow]
  let workDays = 0
  for (let d = new Date(period.start_date + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= period.end_date; d.setUTCDate(d.getUTCDate() + 1)) {
    if (!rest.includes(d.getUTCDay())) workDays++
  }
  const ctx = { formulas, normalHours: base.normalHours,
    sso: period.company_report_month ? { month: period.company_report_month, prevBase: toSatang(ctxSso?.prev_base ?? 0), prevDeducted: toSatang(ctxSso?.prev_sso ?? 0) } : null,
    period: { start: period.start_date, end: period.end_date, payDate: period.pay_date, workHours: workDays * base.normalHours },
    person: { hiredOn: person.hired_on, leftOn: person.left_on,
      rateChangedInPeriod: base.rates.some((r) => r.employee_id === empId && r.effective_from > period.start_date && r.effective_from <= period.end_date) },
    w2From: w2?.effective_from ?? null }
  const sugg: SuggestedLine[] = isGuard ? [] : suggestLines(profile, rate, inp, ctx)
  const cur = lines.map((l) => ({ item_code: l.item_code, amount: safeSatang(l.amount) }))
  const ssoSug = isGuard ? null : suggestSso(profile, cur.filter((l) => l.item_code !== 'SSO'), itemMap, ctx)
  const fundSug = isGuard || profile.fund_mode !== 'member' ? [] : suggestFund(cur, itemMap, period.pay_date ?? period.end_date)
  const t = totals(cur, itemMap)
  const ytd = data.ytd.find((y) => y.employee_id === empId) as Ytd | undefined
  const prevPeriod = base.periods.filter((p) => p.end_date < period.start_date).sort((a, b) => b.end_date.localeCompare(a.end_date))[0]

  const applySuggestion = (s: SuggestedLine) => {
    const rest = lines.filter((l) => !(l.item_code === s.item_code && l.source !== 'register'))
    setLines([...rest, { item_code: s.item_code, source: s.canCalc ? 'calc' : 'manual', formula_code: s.canCalc ? s.formula_code : null,
      quantity: s.quantity, rate: s.rate, amount: (s.amount / 100).toFixed(2), register_id: null, note: '', ...NO_REVIEW,
      // A suggestion from a formula that is not approved stays a suggestion; the approved amount needs reviewer + evidence.
      ...(s.canCalc ? {} : { suggested_amount: (s.amount / 100).toFixed(2), suggested_formula: s.formula_code }) }])
  }
  const addRegister = (item: string, id: string, amount: number) => {
    if (lines.some((l) => l.register_id === id)) return
    setLines([...lines, { item_code: item, source: 'register', formula_code: null, quantity: null, rate: null, amount: amount.toFixed(2), register_id: id, note: '', ...NO_REVIEW }])
  }
  const missing = lines.filter(reviewMissing)
  const save = async () => {
    if (missing.length) return onError(`ยอดกรอกเองต้องระบุเหตุผลการตรวจและหลักฐานอ้างอิง: ${missing.map((l) => itemMap.get(l.item_code)?.name).join(', ')}`)
    setBusy(true)
    const r = await supabase.rpc('save_payroll_employee', {
      p_period_id: period.id, p_employee_id: empId, p_inputs: { ...inp, attendance_checked: checked },
      p_lines: lines.map((l) => ({ ...l, amount: l.amount.replace(/,/g, ''),
        suggested_amount: l.suggested_amount === null ? null : l.suggested_amount.replace(/,/g, '') })),
    })
    setBusy(false)
    if (r.error) return onError(errorText(r.error))
    await onSaved(`บันทึก ${person.employee_code} แล้ว`)
  }

  const manualItems = base.items.filter((i) => i.active && !i.register_kind && i.kind !== 'employer'
    && (isGuard ? ['GUARD_PAY', 'GUARD_OT', 'OTHER_INCOME', 'SSO', 'TAX', 'OTHER_DEDUCTION'].includes(i.code) : !i.code.startsWith('GUARD')))
  const loans = regs.loans.filter((l) => l.employee_id === empId && l.status === 'active' && l.balance > 0)
  const advances = regs.advances.filter((a) => a.employee_id === empId && (regs.balance.get(a.id) ?? 0) > 0)
  const snacks = regs.snacks.filter((s) => s.employee_id === empId && (regs.balance.get(s.id) ?? 0) > 0)

  return (
    <aside className="card panel">
      <h2>{person.employee_code} {person.full_name}</h2>
      {isGuard && <p className="warn small"><b>รอตรวจสูตรเฉพาะ รปภ.</b> กรอกเฉพาะยอดที่ตรวจแล้ว ไม่ใช้สูตรพนักงานทั่วไป และไม่คิดเบี้ยขยันอัตโนมัติ</p>}
      {!isGuard && !rate && <p className="warn small">ยังไม่มีอัตราจากชีตฐานเงินเดือนที่มีผลในงวดนี้</p>}
      {rate && !isGuard && <p className="muted small">อัตรา (มีผล {dateText(rate.effective_from)}): P {rate.monthly_salary ?? '—'} · Q {rate.daily_wage ?? '—'} · R {rate.allowance_per_day ?? '—'}/วัน · S {rate.skill_per_day ?? '—'}/วัน · T {rate.dirty_amount ?? '—'} · U {rate.position_amount ?? '—'} · V {rate.safety_amount ?? '—'} <span className="warn">(T/U/V รอตรวจเงื่อนไข)</span></p>}

      <h3>หน่วย (จากเวลาทำงานที่ HR ตรวจแล้ว)</h3>
      <ScanPanelHead period={period} empId={empId} saved={saved} scanNow={scanNow} isGuard={isGuard} editable={editable} base={base}
        onApplied={onSaved} onError={onError} />
      <div className="grid2">
        {INPUT_LABEL.map(([k, label]) => (
          <label key={k} className="small">{label}{(SCAN_FIELDS as readonly string[]).includes(k) && <OriginBadge value={inp[k]} stored={saved?.scan_proposal ?? null} field={k as ScanField} />}
            <input inputMode="decimal" disabled={!editable} value={String(inp[k])}
            onChange={(e) => setInp({ ...inp, [k]: Number(e.target.value) || 0 })} /></label>
        ))}
      </div>
      <label className="check small"><input type="checkbox" checked={checked} disabled={!editable} onChange={(e) => setChecked(e.target.checked)} /> ตรวจเวลาทำงานแล้ว</label>
      {inp.unpaid_days > 0 && profile.pay_basis === 'monthly' && <p className="warn small">รายเดือนมีลาไม่รับค่าจ้าง: สูตร W2 ยังไม่เปิดใช้ (ข้อเสนอในเอกสาร) กรอกยอดปรับที่ตรวจแล้วเอง</p>}

      {!isGuard && (
        <>
          <h3>ค่าแนะนำจากสูตร</h3>
          <table className="slip"><tbody>
            {[...sugg, ...(ssoSug ? [ssoSug] : []), ...fundSug].map((s, i) => (
              <tr key={i}>
                <td>{itemMap.get(s.item_code)?.name} <span className="muted small">{s.formula_code}{s.quantity !== null ? ` · ${s.quantity} × ${s.rate ?? ''}` : ''}</span>
                  {s.note && <div className="muted small">{s.note}</div>}</td>
                <td className="num">{fmtBaht(s.amount)}</td>
                <td>{s.canCalc ? <span className="ok small">เปิดใช้</span> : <span className="warn small">รอยืนยัน</span>}</td>
                <td><button className="secondary" disabled={!editable} onClick={() => applySuggestion(s)}>{s.canCalc ? 'ใช้' : 'คัดลอกไปกรอก'}</button></td>
              </tr>
            ))}
          </tbody></table>
          <p className="muted small">สูตรที่ยัง “รอยืนยัน” ใช้กับเงินจริงไม่ได้ ระบบคัดลอกเป็นยอดกรอกเองให้ตรวจก่อนบันทึก</p>
        </>
      )}

      <h3>รายการของงวดนี้</h3>
      <table className="slip"><tbody>
        {lines.map((l, i) => {
          const upd = (v: Partial<Draft>) => setLines(lines.map((x, j) => j === i ? { ...x, ...v } : x))
          return (
            <Fragment key={i}>
              <tr>
                <td style={{ minWidth: 150 }}>{itemMap.get(l.item_code)?.name}<div className="muted small">{l.source === 'calc' ? `สูตร ${l.formula_code}` : l.source === 'register' ? 'จากทะเบียน' : 'ยอดอนุมัติ (กรอกเอง)'}</div></td>
                <td><input inputMode="decimal" value={l.amount} disabled={!editable || l.source !== 'manual'} style={{ width: 90 }}
                  onChange={(e) => upd({ amount: e.target.value })} /></td>
                <td><input placeholder="หมายเหตุ" style={{ width: '100%' }} value={l.note} disabled={!editable} onChange={(e) => upd({ note: e.target.value })} /></td>
                <td><button className="link" disabled={!editable} onClick={() => setLines(lines.filter((_, j) => j !== i))}>ลบ</button></td>
              </tr>
              {l.source === 'manual' && (
                <tr className="review"><td colSpan={4} className="small">
                  <div>ยอดแนะนำ {l.suggested_amount !== null ? <b>{fmtBaht(safeSatang(l.suggested_amount))}</b> : '—'}{l.suggested_formula ? ` (สูตร ${l.suggested_formula} รอยืนยัน)` : ''}
                    {' '}· ยอดอนุมัติ <b>{fmtBaht(safeSatang(l.amount))}</b>
                    {l.suggested_amount !== null && safeSatang(l.suggested_amount) !== safeSatang(l.amount) && <span className="warn"> · ต่างจากยอดแนะนำ {fmtBaht(safeSatang(l.amount) - safeSatang(l.suggested_amount))}</span>}</div>
                  <div className="grid2">
                    <label>เหตุผลการตรวจ<input value={l.review_reason} disabled={!editable} placeholder="เช่น ตรวจกับใบลงเวลา/ยืนยันกับบัญชี" onChange={(e) => upd({ review_reason: e.target.value })} /></label>
                    <label>หลักฐานอ้างอิง<input value={l.evidence_ref} disabled={!editable} placeholder="เลขเอกสาร/ชื่อไฟล์/แถว" onChange={(e) => upd({ evidence_ref: e.target.value })} /></label>
                  </div>
                  <div className="muted">{l.reviewed_at ? `ผู้ตรวจ ${reviewerName(base, l.reviewed_by)} · ${new Date(l.reviewed_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })}` : 'ผู้ตรวจและเวลาบันทึกอัตโนมัติเมื่อกดบันทึก'}
                    {reviewMissing(l) && <span className="error"> · ยังขาดเหตุผล/หลักฐาน</span>}</div>
                </td></tr>
              )}
            </Fragment>
          )
        })}
      </tbody></table>
      {editable && (
        <div className="row">
          <select value="" onChange={(e) => e.target.value && setLines([...lines, { item_code: e.target.value, source: 'manual', formula_code: null, quantity: null, rate: null, amount: '0', register_id: null, note: '', ...NO_REVIEW }])}>
            <option value="">+ เพิ่มรายการกรอกเอง</option>
            {manualItems.map((i) => <option key={i.code} value={i.code}>{i.name}{i.condition_note ? ` (${i.condition_note})` : ''}</option>)}
          </select>
        </div>
      )}

      {editable && (loans.length + advances.length + snacks.length > 0 || (dil && !isGuard)) && (
        <>
          <h3>ดึงจากทะเบียน (ตัดหนี้ตอนยืนยันจ่าย)</h3>
          <ul className="small">
            {loans.map((l) => <li key={l.id}>สัญญา {l.contract_no} คงเหลือ {baht(l.balance)} งวดละ {baht(l.installment_amount)} ({l.paid_installments}/{l.installments})
              <button className="link" onClick={() => addRegister('LOAN', l.id, Math.min(l.installment_amount, l.balance))}>หักงวดนี้</button></li>)}
            {advances.map((a) => <li key={a.id}>เบิก {a.doc_no} {dateText(a.advanced_on)} คงเหลือ {baht(regs.balance.get(a.id) ?? 0)}
              <button className="link" onClick={() => addRegister('ADVANCE', a.id, regs.balance.get(a.id) ?? 0)}>หักงวดนี้</button></li>)}
            {snacks.map((s) => <li key={s.id}>{s.description} {dateText(s.bought_on)} คงเหลือ {baht(regs.balance.get(s.id) ?? 0)}
              <button className="link" onClick={() => addRegister('SNACK', s.id, regs.balance.get(s.id) ?? 0)}>หักงวดนี้</button></li>)}
            {dil && !isGuard && (
              <li>เบี้ยขยันรอบ {dil.round_month.slice(0, 7)}: {RESULT_LABEL[dil.result]}{dil.amount !== null ? ` ${baht(dil.amount)}` : ''} (ติดต่อกัน {dil.streak_after ?? '—'} รอบ)
                {dil.needs_review && <span className="warn"> · ผลถูกแก้ ต้องตรวจ</span>}
                {dil.result === 'pass' && !dil.needs_review && <button className="link" onClick={() => addRegister('DILIGENCE', dil.id, dil.amount ?? 0)}>ใส่ในงวดนี้</button>}</li>
            )}
          </ul>
        </>
      )}

      <table className="slip"><tbody>
        <tr className="total"><td>รวมรายได้</td><td className="num">{fmtBaht(t.income)}</td></tr>
        <tr><td>รวมรายการหัก</td><td className="num">{fmtBaht(t.deduction)}</td></tr>
        {t.employer > 0 && <tr><td className="muted">นายจ้างสมทบ (ไม่หักจากสุทธิ)</td><td className="num muted">{fmtBaht(t.employer)}</td></tr>}
        <tr className="net"><td>รับสุทธิ</td><td className="num">{fmtBaht(t.net)}</td></tr>
      </tbody></table>
      {t.net < 0 && <p className="error small">รายการหักมากกว่ารายได้ ตรวจสิทธิหักตาม ม.76 ก่อน</p>}

      <h3>เทียบยอด</h3>
      <table className="slip small"><thead><tr><th /><th>งวดก่อน{prevPeriod ? ` (${prevPeriod.name})` : ''}</th><th>งวดนี้</th><th>รวมเดือนประกันสังคม</th><th>สะสมทั้งปี (วันจ่าย)</th></tr></thead>
        <tbody>
          <tr><td>ฐานประกันสังคม</td><td className="num">{baht(ctxSso?.prev_base ?? 0)}</td><td className="num">{fmtBaht(sumBase(cur, itemMap))}</td><td className="num">{fmtBaht(toSatang(ctxSso?.prev_base ?? 0) + sumBase(cur, itemMap))}</td><td>—</td></tr>
          <tr><td>ประกันสังคม</td><td className="num">{baht(ctxSso?.prev_sso ?? 0)}</td><td className="num">{fmtBaht(cur.filter((l) => l.item_code === 'SSO').reduce((a, b) => a + b.amount, 0))}</td>
            <td className="num">{fmtBaht(toSatang(ctxSso?.prev_sso ?? 0) + cur.filter((l) => l.item_code === 'SSO').reduce((a, b) => a + b.amount, 0))}</td><td className="num">{baht(ytd?.sso ?? 0)}</td></tr>
          <tr><td>รายได้</td><td>—</td><td className="num">{fmtBaht(t.income)}</td><td>—</td><td className="num">{baht(ytd?.income ?? 0)}</td></tr>
          <tr><td>ภาษี</td><td>—</td><td className="num">{fmtBaht(cur.filter((l) => l.item_code === 'TAX').reduce((a, b) => a + b.amount, 0))}</td><td>—</td><td className="num">{baht(ytd?.tax ?? 0)}</td></tr>
        </tbody></table>
      <p className="muted small">สะสมทั้งปีนับเฉพาะงวดที่ยืนยันจ่ายแล้ว + ประวัติที่นำเข้า + ยอดยกมา{ctxSso?.open_periods ? ` · งวดที่ยังไม่ปิดในเดือนเดียวกัน: ${ctxSso.open_periods}` : ''}</p>

      {editable && <button className="primary" disabled={busy} onClick={save}>บันทึก</button>}
    </aside>
  )
}

function pick(r: InputRow): Inputs {
  return { days_worked: r.days_worked, holiday_worked_days: r.holiday_worked_days ?? 0, paid_holiday_days: r.paid_holiday_days, paid_leave_days: r.paid_leave_days, unpaid_days: r.unpaid_days,
    unpaid_leave_hours: r.unpaid_leave_hours, ot_hours: r.ot_hours, holiday_work_hours: r.holiday_work_hours, holiday_ot_hours: r.holiday_ot_hours }
}
function safeSatang(s: string): number {
  try { return toSatang(s) } catch { return 0 }
}
function sumBase(lines: { item_code: string; amount: number }[], items: Map<string, { in_sso_base: string }>) {
  return lines.filter((l) => items.get(l.item_code)?.in_sso_base === 'yes').reduce((a, b) => a + b.amount, 0)
}

function reviewerName(base: Base, id: string | null): string {
  if (!id) return '—'
  const p = base.people.find((x) => x.id === id)
  return p ? `${p.employee_code} ${p.full_name}` : 'ผู้ใช้ระบบ'
}

function ScanCell({ now, saved, guard }: { now: ScanProposal | undefined; saved: InputRow | undefined; guard: boolean }) {
  if (!now || now.scan_rows === 0) return <span className="muted">—</span>
  const changed = scanChanged(saved?.scan_proposal, now)
  return (
    <>
      {now.days_worked} วัน{now.ot_hours ? ` · OT ${now.ot_hours}` : ''}{now.holiday_work_hours ? ` · วันหยุด ${now.holiday_work_hours} ชม.` : ''}
      {now.pending_days > 0 && <span className="warn"> · รอตรวจ {now.pending_days}</span>}
      {guard ? <span className="muted"> · รปภ. ดูอย่างเดียว</span> : saved?.scan_proposal ? (changed ? <span className="error"> · สแกนเปลี่ยน</span> : <span className="ok"> · ดึงแล้ว</span>) : <span className="muted"> · ยังไม่ดึง</span>}
    </>
  )
}

function OriginBadge({ value, stored, field }: { value: number; stored: ScanProposal | null; field: ScanField }) {
  const o = fieldOrigin(value, stored, field)
  if (o.kind === 'none') return null
  return o.kind === 'scan'
    ? <span className="ok small"> · จากสแกน</span>
    : <span className="warn small"> · แก้โดย HR (สแกน {o.scan})</span>
}

function ScanPanelHead({ period, empId, saved, scanNow, isGuard, editable, base, onApplied, onError }: {
  period: Period; empId: string; saved: InputRow | undefined; scanNow: ScanProposal | null; isGuard: boolean; editable: boolean; base: Base
  onApplied: (t: string) => Promise<void>; onError: (t: string) => void
}) {
  const [days, setDays] = useState<ScanDay[] | null>(null)
  const [busy, setBusy] = useState(false)
  if (!scanNow || scanNow.scan_rows === 0) return <p className="muted small">ไม่มีข้อมูลสแกนของคนนี้ในงวดนี้ กรอกหน่วยเอง</p>
  const changed = scanChanged(saved?.scan_proposal, scanNow)
  const apply = async () => {
    setBusy(true)
    const r = await supabase.rpc('apply_scan_to_payroll', { p_period_id: period.id, p_employee_ids: [empId] })
    setBusy(false)
    if (r.error) return onError(errorText(r.error))
    await onApplied(applySummary(r.data as ApplyResult))
  }
  const loadDays = async () => {
    if (days) return
    try { setDays(await loadScanDays(period.id, empId)) } catch (e) { onError(errorText(e)) }
  }
  return (
    <div className="small">
      <p>สแกนเสนอ: <b>{scanNow.days_worked}</b> วัน · OT <b>{scanNow.ot_hours}</b> ชม. · ทำงานวันหยุด <b>{scanNow.holiday_work_hours}</b> ชม. ({scanNow.holiday_worked_days} วัน) · OT วันหยุด <b>{scanNow.holiday_ot_hours}</b> ชม.
        {' '}· สาย {scanNow.late_days} วัน รวม {minutesText(scanNow.late_minutes)} <span className="muted">(แสดงอย่างเดียว ไม่หักเงิน)</span></p>
      {scanNow.pending_days > 0 && <p className="warn">รอตรวจ {scanNow.pending_days} วัน: ไม่มีสแกน {scanNow.no_scan_days} · สแกนไม่ครบ {scanNow.in_only_days}
        {scanNow.summary_only_days ? ` · มีแค่สรุปรายวัน ${scanNow.summary_only_days}` : ''}{scanNow.conflict_days ? ` · ข้อมูลขัดแย้งรอเลือก ${scanNow.conflict_days}` : ''} (ไม่นับเป็นวันทำงานและไม่ถือว่าขาดงาน)</p>}
      {isGuard && <p className="warn">รปภ.: แสดงข้อมูลสแกนให้ดูเท่านั้น ไม่เติมหน่วยอัตโนมัติ</p>}
      {saved?.scan_applied_at
        ? <p className="muted">ดึงจากสแกนล่าสุด {new Date(saved.scan_applied_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })} โดย {who(base, saved.scan_applied_by)}
            {saved.updated_at !== saved.scan_applied_at && <> · แก้ล่าสุด {new Date(saved.updated_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })} โดย {who(base, saved.updated_by)}</>}
            {changed && <span className="error"> · ข้อมูลสแกนเปลี่ยนหลังดึง</span>}</p>
        : <p className="muted">ยังไม่ได้ดึงค่าจากสแกนเข้าหน่วยของคนนี้</p>}
      {editable && !isGuard && <button className="secondary" disabled={busy} onClick={apply}>ดึงจากสแกนเฉพาะคนนี้</button>}
      <details onToggle={(e) => (e.target as HTMLDetailsElement).open && void loadDays()}>
        <summary>ดูรายวันจากสแกน</summary>
        {!days ? <p className="muted">กำลังโหลด…</p> : (
          <table className="small">
            <thead><tr><th>วันที่</th><th>เข้า</th><th>ออก</th><th>สาย</th><th>นับ OT</th><th>ผล</th><th>สถานะที่บันทึก</th></tr></thead>
            <tbody>
              {days.filter((d) => d.outcome !== 'not_employed').map((d) => (
                <tr key={d.work_date} className={PENDING.has(d.outcome) || d.conflict ? 'warn' : ''}>
                  <td style={{ whiteSpace: 'nowrap' }}>{shortDay(d.work_date)}</td><td>{d.in_time ?? '—'}</td><td>{d.out_time ?? '—'}</td>
                  <td>{d.late_minutes ? `${d.late_minutes} น.` : ''}</td><td>{d.ot_count ?? ''}</td>
                  <td>{OUTCOME_LABEL[d.outcome]}{d.outcome === 'holiday_worked' ? ` ${d.holiday_hours} ชม.` : ''}{d.conflict ? ' · มีข้อมูลขัดแย้งรอเลือก' : ''}{d.absent_flag ? ' · เครื่องขึ้น ขาด=Y' : ''}</td>
                  <td>{d.day_status ? DAY_STATUS[d.day_status] ?? d.day_status : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </details>
    </div>
  )
}
const DOW_TH = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส']
function shortDay(iso: string): string {
  const d = new Date(iso + 'T00:00:00Z')
  return `${DOW_TH[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}`
}
const DAY_STATUS: Record<string, string> = { worked: 'มาทำงาน', absent: 'ขาดงาน (HR ยืนยัน)', leave: 'ลา', holiday: 'วันหยุด', rest_day: 'วันหยุดประจำสัปดาห์', forgot_scan: 'ลืมสแกน', pending_fix: 'รอแก้เวลา' }
function who(base: Base, id: string | null): string {
  if (!id) return '—'
  const p = base.people.find((x) => x.id === id)
  return p ? `${p.employee_code} ${p.full_name}` : 'ผู้ใช้ระบบ'
}
