// Loans, advances and water/snack purchases with an append-only ledger. Balances are cut only when a payment is confirmed.
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { loadRegisters } from '../../../lib/payroll/api'
import { supabase } from '../../../lib/supabase'
import { errorText } from '../../../lib/text'
import { dateText } from '../../../lib/time'
import type { Base } from './PayrollWorkPage'

type Regs = Awaited<ReturnType<typeof loadRegisters>>
const ENTRY: Record<string, string> = { issue: 'ตั้งหนี้', opening: 'ยอดยกมา', deduction: 'หักเงินเดือน', cash_repayment: 'ชำระเงินสด', adjustment: 'ปรับปรุง', reversal: 'กลับรายการ' }
const today = () => new Date().toISOString().slice(0, 10)

export function RegistersTab({ base }: { base: Base }) {
  const [regs, setRegs] = useState<Regs | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [loan, setLoan] = useState({ contract_no: '', employee_id: '', principal: '', installment_amount: '', installments: '', consent_note: '', approved_on: today(), interest_note: 'ไม่คิดดอกเบี้ย', opening_balance: '', opening_paid_installments: '', opening_ref_date: '' })
  const [adv, setAdv] = useState({ doc_no: '', employee_id: '', advanced_on: today(), amount: '', note: '' })
  const [snack, setSnack] = useState({ employee_id: '', bought_on: today(), description: 'ค่าน้ำ/ขนม', amount: '', note: '' })
  const [entry, setEntry] = useState({ ref: '', kind: 'loan', entry: 'cash_repayment', amount: '', note: '' })
  const [show, setShow] = useState<string | null>(null)
  const people = new Map(base.people.map((p) => [p.id, p]))
  const name = (id: string) => `${people.get(id)?.employee_code ?? ''} ${people.get(id)?.full_name ?? ''}`

  const load = useCallback(async () => {
    try { setRegs(await loadRegisters()) } catch (e) { setMsg({ ok: false, text: errorText(e) }) }
  }, [])
  useEffect(() => { void load() }, [load])

  const done = async (r: { error: unknown }, ok: string) => {
    setMsg(r.error ? { ok: false, text: errorText(r.error) } : { ok: true, text: ok })
    if (!r.error) await load()
    return !r.error
  }
  const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(/,/g, '')))
  const addLoan = async (e: FormEvent) => {
    e.preventDefault()
    const r = await supabase.from('loans').insert({ ...loan, principal: num(loan.principal), installment_amount: num(loan.installment_amount),
      installments: num(loan.installments), opening_balance: num(loan.opening_balance), opening_paid_installments: num(loan.opening_paid_installments),
      opening_ref_date: loan.opening_ref_date || null })
    if (await done(r, 'บันทึกสัญญาแล้ว')) setLoan({ ...loan, contract_no: '', principal: '', installment_amount: '', installments: '', opening_balance: '', opening_paid_installments: '', opening_ref_date: '' })
  }
  const empSelect = (v: string, set: (v: string) => void) => (
    <select value={v} onChange={(e) => set(e.target.value)} required>
      <option value="">— พนักงาน —</option>
      {base.people.filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.employee_code} {p.full_name}</option>)}
    </select>
  )
  if (!regs) return <p className="muted">กำลังโหลด…</p>
  const ledgerOf = (id: string) => regs.ledger.filter((l) => l.ref_id === id)

  return (
    <>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      <section className="card wide">
        <h2>สัญญาเงินกู้</h2>
        <table><thead><tr><th>สัญญา</th><th>พนักงาน</th><th className="num">เงินต้น</th><th className="num">งวดละ</th><th>ผ่อนแล้ว</th><th className="num">คงเหลือ</th><th>หลักฐานยินยอม</th><th>สถานะ</th><th /></tr></thead>
          <tbody>{regs.loans.map((l) => (
            <tr key={l.id}><td>{l.contract_no}</td><td>{name(l.employee_id)}</td><td className="num">{l.principal.toLocaleString('th-TH')}</td><td className="num">{l.installment_amount.toLocaleString('th-TH')}</td>
              <td>{l.paid_installments}/{l.installments}</td><td className="num"><b>{l.balance.toLocaleString('th-TH', { minimumFractionDigits: 2 })}</b></td><td className="small">{l.consent_note}</td><td>{l.status}</td>
              <td><button className="link" onClick={() => setShow(show === l.id ? null : l.id)}>ประวัติ</button></td></tr>))}
          </tbody></table>
        {show && ledgerOf(show).length > 0 && <Ledger rows={ledgerOf(show)} />}
        <details><summary>เพิ่มสัญญา</summary>
          <form onSubmit={addLoan}>
            <div className="row">
              <input placeholder="เลขที่สัญญา" value={loan.contract_no} onChange={(e) => setLoan({ ...loan, contract_no: e.target.value })} required />
              {empSelect(loan.employee_id, (v) => setLoan({ ...loan, employee_id: v }))}
              <input placeholder="เงินต้น" inputMode="decimal" value={loan.principal} onChange={(e) => setLoan({ ...loan, principal: e.target.value })} required />
              <input placeholder="งวดละ" inputMode="decimal" value={loan.installment_amount} onChange={(e) => setLoan({ ...loan, installment_amount: e.target.value })} required />
              <input placeholder="จำนวนงวด" inputMode="numeric" value={loan.installments} onChange={(e) => setLoan({ ...loan, installments: e.target.value })} required />
              <label className="small">วันที่อนุมัติ<input type="date" value={loan.approved_on} onChange={(e) => setLoan({ ...loan, approved_on: e.target.value })} required /></label>
            </div>
            <label>หลักฐานความยินยอมให้หักเงิน (ม.76)<input value={loan.consent_note} onChange={(e) => setLoan({ ...loan, consent_note: e.target.value })} required placeholder="เช่น หนังสือยินยอมลงวันที่ ..." /></label>
            <label>ดอกเบี้ย<input value={loan.interest_note} onChange={(e) => setLoan({ ...loan, interest_note: e.target.value })} /></label>
            <div className="row small">
              <span>สัญญาเดิมจากไฟล์เก่า:</span>
              <input placeholder="ยอดคงเหลือยกมา" inputMode="decimal" value={loan.opening_balance} onChange={(e) => setLoan({ ...loan, opening_balance: e.target.value })} />
              <input placeholder="ผ่อนไปแล้ว (งวด)" inputMode="numeric" value={loan.opening_paid_installments} onChange={(e) => setLoan({ ...loan, opening_paid_installments: e.target.value })} />
              <label>ณ วันที่<input type="date" value={loan.opening_ref_date} onChange={(e) => setLoan({ ...loan, opening_ref_date: e.target.value })} /></label>
            </div>
            <button className="primary">บันทึกสัญญา</button>
          </form>
        </details>
      </section>

      <section className="card wide">
        <h2>เงินเบิก</h2>
        <table><thead><tr><th>เลขที่</th><th>พนักงาน</th><th>วันที่</th><th className="num">ยอด</th><th className="num">คงเหลือ</th><th /></tr></thead>
          <tbody>{regs.advances.map((a) => (
            <tr key={a.id}><td>{a.doc_no}</td><td>{name(a.employee_id)}</td><td>{dateText(a.advanced_on)}</td><td className="num">{a.amount.toLocaleString('th-TH')}</td>
              <td className="num">{(regs.balance.get(a.id) ?? 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })}</td><td><button className="link" onClick={() => setShow(show === a.id ? null : a.id)}>ประวัติ</button></td></tr>))}
          </tbody></table>
        {show && regs.advances.some((a) => a.id === show) && <Ledger rows={ledgerOf(show)} />}
        <form className="row" onSubmit={async (e) => { e.preventDefault(); if (await done(await supabase.from('advances').insert({ ...adv, amount: num(adv.amount) }), 'บันทึกเงินเบิกแล้ว')) setAdv({ ...adv, doc_no: '', amount: '' }) }}>
          <input placeholder="เลขที่เอกสาร" value={adv.doc_no} onChange={(e) => setAdv({ ...adv, doc_no: e.target.value })} required />
          {empSelect(adv.employee_id, (v) => setAdv({ ...adv, employee_id: v }))}
          <input type="date" value={adv.advanced_on} onChange={(e) => setAdv({ ...adv, advanced_on: e.target.value })} required />
          <input placeholder="ยอด" inputMode="decimal" value={adv.amount} onChange={(e) => setAdv({ ...adv, amount: e.target.value })} required />
          <button className="primary">เพิ่ม</button>
        </form>
      </section>

      <section className="card wide">
        <h2>ค่าน้ำ/ขนม (ซื้อจริงรายครั้ง)</h2>
        <table><thead><tr><th>วันที่</th><th>พนักงาน</th><th>รายการ</th><th className="num">ยอด</th><th className="num">คงเหลือ</th></tr></thead>
          <tbody>{regs.snacks.slice(0, 200).map((s) => (
            <tr key={s.id}><td>{dateText(s.bought_on)}</td><td>{name(s.employee_id)}</td><td>{s.description}</td><td className="num">{s.amount.toLocaleString('th-TH')}</td>
              <td className="num">{(regs.balance.get(s.id) ?? 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })}</td></tr>))}
          </tbody></table>
        <form className="row" onSubmit={async (e) => { e.preventDefault(); if (await done(await supabase.from('snack_purchases').insert({ ...snack, amount: num(snack.amount) }), 'บันทึกแล้ว')) setSnack({ ...snack, amount: '' }) }}>
          {empSelect(snack.employee_id, (v) => setSnack({ ...snack, employee_id: v }))}
          <input type="date" value={snack.bought_on} onChange={(e) => setSnack({ ...snack, bought_on: e.target.value })} required />
          <input value={snack.description} onChange={(e) => setSnack({ ...snack, description: e.target.value })} required />
          <input placeholder="ยอด" inputMode="decimal" value={snack.amount} onChange={(e) => setSnack({ ...snack, amount: e.target.value })} required />
          <button className="primary">เพิ่ม</button>
        </form>
        <p className="muted small">การหักค่าน้ำ/ขนม เงินเบิก และเงินกู้จากค่าจ้างต้องมีสิทธิหักตาม พ.ร.บ.คุ้มครองแรงงาน ม.76 และหลักฐานความยินยอม</p>
      </section>

      <section className="card">
        <h2>ชำระเงินสด / ปรับปรุงยอด</h2>
        <div className="row">
          <select value={entry.kind} onChange={(e) => setEntry({ ...entry, kind: e.target.value, ref: '' })}><option value="loan">เงินกู้</option><option value="advance">เงินเบิก</option><option value="snack">ค่าน้ำ/ขนม</option></select>
          <select value={entry.ref} onChange={(e) => setEntry({ ...entry, ref: e.target.value })}>
            <option value="">— รายการ —</option>
            {entry.kind === 'loan' && regs.loans.map((l) => <option key={l.id} value={l.id}>{l.contract_no} {name(l.employee_id)}</option>)}
            {entry.kind === 'advance' && regs.advances.map((a) => <option key={a.id} value={a.id}>{a.doc_no} {name(a.employee_id)}</option>)}
            {entry.kind === 'snack' && regs.snacks.map((s) => <option key={s.id} value={s.id}>{s.bought_on} {name(s.employee_id)} {s.amount}</option>)}
          </select>
          <select value={entry.entry} onChange={(e) => setEntry({ ...entry, entry: e.target.value })}><option value="cash_repayment">ชำระเงินสด</option><option value="adjustment">ปรับปรุง (+/−)</option></select>
          <input placeholder="ยอด" inputMode="decimal" value={entry.amount} onChange={(e) => setEntry({ ...entry, amount: e.target.value })} />
          <input placeholder="หมายเหตุ" value={entry.note} onChange={(e) => setEntry({ ...entry, note: e.target.value })} />
          <button className="primary" disabled={!entry.ref} onClick={async () => { if (await done(await supabase.rpc('record_debt_entry', { p_kind: entry.kind, p_ref_id: entry.ref, p_entry: entry.entry, p_amount: num(entry.amount), p_note: entry.note }), 'บันทึกแล้ว')) setEntry({ ...entry, amount: '', note: '' }) }}>บันทึก</button>
        </div>
      </section>
    </>
  )
}

function Ledger({ rows }: { rows: Regs['ledger'] }) {
  return (
    <table className="small"><thead><tr><th>เวลา</th><th>รายการ</th><th className="num">ยอด</th><th>หมายเหตุ</th></tr></thead>
      <tbody>{rows.map((l) => <tr key={l.id}><td>{l.at.slice(0, 16).replace('T', ' ')}</td><td>{ENTRY[l.entry] ?? l.entry}</td><td className="num">{l.amount.toLocaleString('th-TH', { minimumFractionDigits: 2 })}</td><td>{l.note}</td></tr>)}</tbody></table>
  )
}
