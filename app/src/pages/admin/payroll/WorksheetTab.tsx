// One-page payroll worksheet: list of people for the period + side panel to enter units, check suggestions,
// add manual / register lines, and see previous period / this period / month / YTD.
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  loadPeriod, loadRegisters, loadDiligence, rateOn, PAYROLL_STATUS,
  type DiligenceResult, type InputRow, type LineRow, type Payment, type Period, type SsoContext, type Ytd,
} from '../../../lib/payroll/api'
import { fmtBaht, toSatang } from '../../../lib/payroll/money'
import { roundPaidBy, RESULT_LABEL } from '../../../lib/payroll/diligence'
import { companySsoMonth, payDateMonth } from '../../../lib/payroll/sso'
import { EMPTY_INPUTS, suggestFund, suggestLines, suggestSso, totals, type Inputs, type SuggestedLine } from '../../../lib/payroll/worksheet'
import { supabase } from '../../../lib/supabase'
import { errorText } from '../../../lib/text'
import { dateText } from '../../../lib/time'
import type { Base } from './PayrollWorkPage'

type Draft = { item_code: string; source: 'calc' | 'manual' | 'register'; formula_code: string | null; quantity: number | null; rate: number | null; amount: string; register_id: string | null; note: string }
type PeriodData = Awaited<ReturnType<typeof loadPeriod>>
type Regs = Awaited<ReturnType<typeof loadRegisters>>

const baht = (n: number) => fmtBaht(toSatang(n))
const INPUT_LABEL: [keyof Inputs, string][] = [
  ['days_worked', 'วันมาทำงาน'], ['paid_holiday_days', 'วันหยุดที่ได้ค่าจ้าง'], ['paid_leave_days', 'วันลาที่ได้ค่าจ้าง'],
  ['unpaid_days', 'วันลา/ขาดไม่รับค่าจ้าง (รายวัน)'], ['unpaid_leave_hours', 'ชม.ลาไม่รับค่าจ้างที่อนุมัติ (รายเดือน)'], ['ot_hours', 'ชม. OT วันทำงาน'], ['holiday_work_hours', 'ชม. ทำงานวันหยุด'],
  ['holiday_ot_hours', 'ชม. OT วันหยุด'],
]

export function WorksheetTab({ base, period, reloadBase }: { base: Base; period: Period; reloadBase: () => Promise<void> }) {
  const [data, setData] = useState<PeriodData | null>(null)
  const [regs, setRegs] = useState<Regs | null>(null)
  const [dil, setDil] = useState<DiligenceResult[]>([])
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
      const [d, r, g] = await Promise.all([loadPeriod(period), loadRegisters(), round ? loadDiligence(round) : Promise.resolve([])])
      setData(d); setRegs(r); setDil(g.filter((x) => x.status === 'current'))
    } catch (e) { setMsg({ ok: false, text: errorText(e) }) }
  }, [period, round])
  useEffect(() => { void reload() }, [reload])

  const run = async (label: string, f: () => PromiseLike<{ error: unknown } | void>) => {
    setBusy(true); setMsg(null)
    try {
      const r = await f()
      if (r && r.error) throw r.error
      setMsg({ ok: true, text: label })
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
  const sum = (emp: string) => totals((linesBy.get(emp) ?? []).map((l) => ({ item_code: l.item_code, amount: toSatang(l.amount) })), itemMap)
  const grand = roster.reduce((t, e) => { const s = sum(e); return { inc: t.inc + s.income, ded: t.ded + s.deduction, net: t.net + s.net } }, { inc: 0, ded: 0, net: 0 })

  return (
    <>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      <section className="card">
        <h2>{period.name} <span className="small warn">{PAYROLL_STATUS[period.payroll_status]}</span></h2>
        <p className="muted small">รอบทำงาน {dateText(period.start_date)} – {dateText(period.end_date)} · วันที่จ่าย {period.pay_date ? dateText(period.pay_date) : '—'}
          {round ? ` · งวดนี้จ่ายเบี้ยขยันรอบ ${round.slice(0, 7)}` : ' · งวดนี้ไม่จ่ายเบี้ยขยัน'}</p>
        <div className="row">
          <span>เดือนประกันสังคม <b>{(period.sso_month ?? companySsoMonth(period.end_date)).slice(0, 7)}</b> (ตามรอบบริษัท: เดือนที่งวดสิ้นสุด)
            · ส่งบัญชีภายใน {period.sso_report_due ? dateText(period.sso_report_due) : '—'} · ครบกำหนดนำส่ง สปส. {period.sso_remit_due ? dateText(period.sso_remit_due) : '—'}</span>
          <label className="check"><input type="checkbox" checked={period.sso_month_confirmed} disabled={!editable || busy}
            onChange={(e) => run(e.target.checked ? 'ยืนยันเดือนประกันสังคมแล้ว' : 'ยกเลิกการยืนยัน', () => supabase.rpc('set_period_sso_month', { p_period_id: period.id, p_month: period.sso_month ?? companySsoMonth(period.end_date), p_confirmed: e.target.checked }))} />
            ยืนยันเดือนประกันสังคม</label>
        </div>
        {period.pay_date && payDateMonth(period.pay_date) !== (period.sso_month ?? companySsoMonth(period.end_date)) && (
          <p className="warn small">ข้อสังเกตรอตรวจ: งวดนี้จ่ายในเดือน {period.pay_date.slice(0, 7)} แต่รายงานในเดือนประกันสังคม {(period.sso_month ?? '').slice(0, 7)} ตามรอบบริษัท ม.47 ผูกการหักกับการจ่ายค่าจ้าง (ระบบคงรอบบริษัท ไม่เปลี่ยนเอง)</p>
        )}
        <p className="muted small">ระบบเก็บรอบทำงาน วันจ่าย เดือนประกันสังคม และวันครบกำหนดแยกกัน และหักเฉพาะส่วนที่ยังไม่ได้หักในเดือนเดียวกัน (ไม่ถือว่าทุกคนต้องหักครบ 875)</p>
      </section>

      {noProfile.length > 0 && <p className="warn card small">ยังไม่ตั้งค่าผู้รับเงิน {noProfile.length} คน: {noProfile.map((p) => p.employee_code).join(', ')} (ไปที่แท็บตั้งค่า)</p>}

      <div className="sheet">
        <div className="wide">
          <table>
            <thead><tr><th>รหัส</th><th>ชื่อ</th><th>กลุ่ม</th><th className="num">รายได้</th><th className="num">หัก</th><th className="num">สุทธิ</th><th>สถานะ</th></tr></thead>
            <tbody>
              {roster.map((e) => {
                const p = people.get(e); const pr = profiles.get(e)!; const s = sum(e); const pay = payBy.get(e)
                return (
                  <tr key={e} className={sel === e ? 'selected' : ''} onClick={() => setSel(e)} style={{ cursor: 'pointer' }}>
                    <td>{p?.employee_code}</td><td>{p?.full_name}</td>
                    <td>{pr.pay_group === 'security_guard' ? <span className="warn small">รปภ. รอตรวจสูตรเฉพาะ</span> : pr.pay_basis === 'monthly' ? 'รายเดือน' : pr.pay_basis === 'daily' ? 'รายวัน' : 'กรอกเอง'}</td>
                    <td className="num">{fmtBaht(s.income)}</td><td className="num">{fmtBaht(s.deduction)}</td>
                    <td className={'num' + (s.net < 0 ? ' error' : '')}><b>{fmtBaht(s.net)}</b></td>
                    <td className="small">{pay ? `จ่ายแล้ว ${dateText(pay.paid_on)}` : linesBy.has(e) ? 'มีรายการ' : '—'}</td>
                  </tr>
                )
              })}
              <tr className="total"><td colSpan={3}>รวม {roster.length} คน</td><td className="num">{fmtBaht(grand.inc)}</td><td className="num">{fmtBaht(grand.ded)}</td><td className="num">{fmtBaht(grand.net)}</td><td /></tr>
            </tbody>
          </table>
        </div>
        {sel && profiles.get(sel) && (
          <EmployeePanel key={sel + period.id + data.lines.length} empId={sel} base={base} period={period} data={data} regs={regs}
            dil={dil.find((d) => d.employee_id === sel) ?? null} formulas={formulas} itemMap={itemMap} editable={editable}
            onSaved={async (t) => { setMsg({ ok: true, text: t }); await reload() }} onError={(t) => setMsg({ ok: false, text: t })} />
        )}
      </div>

      <section className="card">
        <h2>ขั้นตอนงวด</h2>
        <p className="muted small">ร่าง → ตรวจแล้ว → ปิดงวด (สร้างสลิปฉบับร่างในหน้า “สลิป” เพื่อตรวจ PDF และเผยแพร่ตามเดิม) → ยืนยันจ่ายรายคน (ตัดหนี้เงินกู้/เงินเบิก/ค่าขนมตอนนี้เท่านั้น)</p>
        <div className="row">
          {period.payroll_status === 'draft' && <button className="primary" disabled={busy} onClick={() => run('ยืนยันตรวจแล้ว', () => supabase.rpc('set_payroll_status', { p_period_id: period.id, p_status: 'reviewed' }))}>ยืนยันตรวจแล้ว</button>}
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

function EmployeePanel({ empId, base, period, data, regs, dil, formulas, itemMap, editable, onSaved, onError }: {
  empId: string; base: Base; period: Period; data: PeriodData; regs: Regs; dil: DiligenceResult | null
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
    amount: String(l.amount), register_id: l.register_id, note: l.note ?? '' })))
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
    sso: period.sso_month ? { month: period.sso_month, prevBase: toSatang(ctxSso?.prev_base ?? 0), prevDeducted: toSatang(ctxSso?.prev_sso ?? 0) } : null,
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
      quantity: s.quantity, rate: s.rate, amount: (s.amount / 100).toFixed(2), register_id: null,
      note: s.canCalc ? '' : `ตรวจแล้วจากค่าแนะนำ ${s.formula_code ?? ''}` }])
  }
  const addRegister = (item: string, id: string, amount: number) => {
    if (lines.some((l) => l.register_id === id)) return
    setLines([...lines, { item_code: item, source: 'register', formula_code: null, quantity: null, rate: null, amount: amount.toFixed(2), register_id: id, note: '' }])
  }
  const save = async () => {
    setBusy(true)
    const r = await supabase.rpc('save_payroll_employee', {
      p_period_id: period.id, p_employee_id: empId, p_inputs: { ...inp, attendance_checked: checked },
      p_lines: lines.map((l) => ({ ...l, amount: l.amount.replace(/,/g, '') })),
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
      <div className="grid2">
        {INPUT_LABEL.map(([k, label]) => (
          <label key={k} className="small">{label}<input inputMode="decimal" disabled={!editable} value={String(inp[k])}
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
        {lines.map((l, i) => (
          <tr key={i}>
            <td>{itemMap.get(l.item_code)?.name} <span className="muted small">{l.source === 'calc' ? `สูตร ${l.formula_code}` : l.source === 'register' ? 'จากทะเบียน' : 'กรอกเอง'}</span></td>
            <td><input inputMode="decimal" value={l.amount} disabled={!editable || l.source !== 'manual'} style={{ width: 100 }}
              onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, amount: e.target.value } : x))} /></td>
            <td><input placeholder="หมายเหตุ/เหตุผล" value={l.note} disabled={!editable} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, note: e.target.value } : x))} /></td>
            <td><button className="link" disabled={!editable} onClick={() => setLines(lines.filter((_, j) => j !== i))}>ลบ</button></td>
          </tr>
        ))}
      </tbody></table>
      {editable && (
        <div className="row">
          <select value="" onChange={(e) => e.target.value && setLines([...lines, { item_code: e.target.value, source: 'manual', formula_code: null, quantity: null, rate: null, amount: '0', register_id: null, note: '' }])}>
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
  return { days_worked: r.days_worked, paid_holiday_days: r.paid_holiday_days, paid_leave_days: r.paid_leave_days, unpaid_days: r.unpaid_days,
    unpaid_leave_hours: r.unpaid_leave_hours, ot_hours: r.ot_hours, holiday_work_hours: r.holiday_work_hours, holiday_ot_hours: r.holiday_ot_hours }
}
function safeSatang(s: string): number {
  try { return toSatang(s) } catch { return 0 }
}
function sumBase(lines: { item_code: string; amount: number }[], items: Map<string, { in_sso_base: string }>) {
  return lines.filter((l) => items.get(l.item_code)?.in_sso_base === 'yes').reduce((a, b) => a + b.amount, 0)
}
