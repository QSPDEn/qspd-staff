import { readSheet } from 'read-excel-file/browser'
import writeExcelFile from 'write-excel-file/browser'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import type { Employee } from '../../auth/AuthContext'
import {
  baht, LABEL, monthPeriod, parseCsv, pdfPath, rowsFromTable, sha256Hex, templateTable, toCsv,
  type ImportRow, type PayPeriod, type Payslip,
} from '../../lib/payslip'
import { slipPdf, slipPreviewUrl } from '../../lib/slipRender'
import { supabase } from '../../lib/supabase'
import { errorText } from '../../lib/text'
import { dateText, timeText } from '../../lib/time'

const BUCKET = 'staff-payroll'
type Issue = { row: number | null; field: string | null; message: string }
type DryRun = { ok: boolean; errors: Issue[]; warnings: Issue[]; summary?: { rows: number; replace: number; total_income: number; total_deduction: number; net_pay: number } }
type Pending = { file: File; sha: string; rows: ImportRow[]; result: DryRun; parseNotes: string[] }
type Event = { id: number; at: string; action: string; note: string | null; employee_id: string | null; actor: string | null }

const ACTION: Record<string, string> = {
  create_period: 'สร้างงวด', import: 'นำเข้า', replace: 'แทนที่ (ก่อนเผยแพร่)', revise: 'แก้ไขหลังเผยแพร่', pdf: 'สร้าง PDF', publish: 'เผยแพร่',
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}

export function PayrollPage() {
  const [periods, setPeriods] = useState<PayPeriod[]>([])
  const [periodId, setPeriodId] = useState<string>('')
  const [employees, setEmployees] = useState<Employee[]>([])
  const [slips, setSlips] = useState<Payslip[]>([])
  const [events, setEvents] = useState<Event[]>([])
  const [company, setCompany] = useState('QSPD')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [newType, setNewType] = useState<'monthly' | 'custom'>('custom')
  const [form, setForm] = useState({ month: '', name: '', start: '', end: '', pay: '' })

  const period = periods.find((p) => p.id === periodId) ?? null
  const byId = useMemo(() => Object.fromEntries(employees.map((e) => [e.id, e])), [employees])

  const loadPeriods = useCallback(async () => {
    const [p, e, s] = await Promise.all([
      supabase.from('pay_periods').select('*').order('start_date', { ascending: false }),
      supabase.from('employees').select('*').order('employee_code'),
      supabase.from('settings').select('company_name').single(),
    ])
    if (p.error) return setMsg({ ok: false, text: errorText(p.error) })
    setPeriods((p.data ?? []) as PayPeriod[])
    setEmployees((e.data ?? []) as Employee[])
    if (s.data?.company_name) setCompany(s.data.company_name)
  }, [])

  const loadPeriod = useCallback(async (id: string) => {
    if (!id) return
    const [s, ev] = await Promise.all([
      supabase.from('payslips').select('*').eq('period_id', id),
      supabase.from('payslip_events').select('id, at, action, note, employee_id, actor').eq('period_id', id).order('at', { ascending: false }).limit(200),
    ])
    setSlips(((s.data ?? []) as Payslip[]).sort((a, b) => (byId[a.employee_id]?.employee_code ?? '').localeCompare(byId[b.employee_id]?.employee_code ?? '')))
    setEvents((ev.data ?? []) as Event[])
  }, [byId])

  useEffect(() => { loadPeriods() }, [loadPeriods])
  useEffect(() => { loadPeriod(periodId) }, [periodId, loadPeriod])

  async function createPeriod(e: FormEvent) {
    e.preventDefault()
    setMsg(null)
    const m = newType === 'monthly' && form.month ? monthPeriod(form.month) : null
    const row = {
      period_type: newType,
      name: (form.name || m?.name || '').trim(),
      start_date: m?.start ?? form.start,
      end_date: m?.end ?? form.end,
      pay_date: form.pay || null,
    }
    if (!row.name || !row.start_date || !row.end_date) return setMsg({ ok: false, text: 'กรอกชื่องวดและวันที่ให้ครบ' })
    const { data, error } = await supabase.from('pay_periods').insert(row).select().single()
    if (error) return setMsg({ ok: false, text: /duplicate/.test(error.message) ? 'มีงวดชื่อนี้แล้ว' : errorText(error) })
    setForm({ month: '', name: '', start: '', end: '', pay: '' })
    await loadPeriods()
    setPeriodId(data.id)
  }

  async function downloadTemplate(kind: 'xlsx' | 'csv') {
    const active = employees.filter((e) => e.active)
    const table = templateTable(active)
    const base = `แม่แบบสลิป-${period?.name ?? 'งวด'}`
    if (kind === 'csv') return download(new Blob([toCsv(table)], { type: 'text/csv;charset=utf-8' }), `${base}.csv`)
    const data = table.map((r, i) => r.map((v) => (i === 0 ? { value: String(v), fontWeight: 'bold' as const } : { value: String(v), type: String })))
    download(await writeExcelFile(data).toBlob(), `${base}.xlsx`)
  }

  async function chooseFile(file: File | undefined) {
    setPending(null)
    setMsg(null)
    if (!file || !period) return
    setBusy('กำลังอ่านไฟล์…')
    try {
      const buf = await file.arrayBuffer()
      const table: unknown[][] = /\.csv$/i.test(file.name)
        ? parseCsv(new TextDecoder('utf-8').decode(buf))
        : await readSheet(file)
      const parsed = rowsFromTable(table)
      const parseNotes = [
        ...parsed.missingHeaders.map((h) => `ไม่พบคอลัมน์ “${h}” (ต้องมี)`),
        ...parsed.unknownHeaders.map((h) => `ไม่รู้จักคอลัมน์ “${h}” (จะไม่นำเข้า)`),
      ]
      const sha = await sha256Hex(buf)
      const { data, error } = await supabase.rpc('import_payslips', {
        p_period_id: period.id, p_rows: parsed.rows, p_file_name: file.name, p_file_sha256: sha, p_dry_run: true,
        p_reason: reason || null,
      })
      if (error) throw error
      const result = data as DryRun
      if (parsed.missingHeaders.length) result.ok = false
      setPending({ file, sha, rows: parsed.rows, result, parseNotes })
    } catch (e) {
      setMsg({ ok: false, text: `อ่านไฟล์ไม่ได้: ${errorText(e)}` })
    }
    setBusy(null)
  }

  async function confirmImport() {
    if (!pending || !period) return
    setBusy('กำลังนำเข้า…')
    setMsg(null)
    try {
      const path = `imports/${period.id}/${crypto.randomUUID()}-${pending.file.name.replace(/[^\w.\-ก-๙]+/g, '_')}`
      const up = await supabase.storage.from(BUCKET).upload(path, pending.file, { contentType: pending.file.type || 'application/octet-stream' })
      if (up.error) throw up.error
      const { data, error } = await supabase.rpc('import_payslips', {
        p_period_id: period.id, p_rows: pending.rows, p_file_name: pending.file.name, p_file_sha256: pending.sha,
        p_storage_path: path, p_reason: reason || null, p_dry_run: false,
      })
      if (error) throw error
      const r = data as DryRun
      if (!r.ok) {
        setPending({ ...pending, result: r })
        throw new Error('ข้อมูลไม่ผ่านการตรวจ ไม่มีการนำเข้า')
      }
      setMsg({ ok: true, text: `นำเข้าแล้ว ${r.summary?.rows ?? 0} คน${period.status === 'published' ? ' ต้องกด “สร้าง PDF และเผยแพร่” อีกครั้งเพื่อให้พนักงานเห็นฉบับแก้ไข' : ''}` })
      setPending(null)
      setReason('')
      await loadPeriod(period.id)
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
    }
    setBusy(null)
  }

  async function publish() {
    if (!period) return
    const todo = slips.filter((s) => !s.pdf_path)
    if (!confirm(`สร้าง PDF ${todo.length} ใบ และเผยแพร่งวด “${period.name}” ให้พนักงาน ${slips.length} คนเห็นสลิปของตัวเอง?`)) return
    setMsg(null)
    try {
      let n = 0
      for (const s of todo) {
        const person = byId[s.employee_id]
        setBusy(`กำลังสร้าง PDF ${++n}/${todo.length}…`)
        const pdf = await slipPdf(company, period, person, s)
        const path = pdfPath(s)
        const up = await supabase.storage.from(BUCKET).upload(path, pdf, { contentType: 'application/pdf', upsert: true })
        if (up.error) throw up.error
        const { error } = await supabase.rpc('set_payslip_pdf', { p_payslip_id: s.id, p_revision: s.revision, p_path: path })
        if (error) throw error
      }
      setBusy('กำลังเผยแพร่…')
      const { error } = await supabase.rpc('publish_pay_period', { p_period_id: period.id })
      if (error) throw error
      setMsg({ ok: true, text: 'เผยแพร่แล้ว พนักงานเห็นสลิปของตัวเองในเมนู “สลิปเงินเดือน”' })
      await loadPeriods()
      await loadPeriod(period.id)
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) })
      await loadPeriod(period.id)
    }
    setBusy(null)
  }

  const totals = slips.reduce((t, s) => ({ inc: t.inc + Number(s.total_income), ded: t.ded + Number(s.total_deduction), net: t.net + Number(s.net_pay) }), { inc: 0, ded: 0, net: 0 })
  const needPdf = slips.filter((s) => !s.pdf_path).length

  return (
    <main className="wide">
      <h1>เงินเดือน (นำเข้าสลิป)</h1>
      <p className="muted small">ระบบไม่คำนวณเงินเดือนและไม่หักเงินจากการมาสายอัตโนมัติ ยอดทั้งหมดมาจากไฟล์ Excel ที่ฝ่ายเงินเดือนคำนวณและอนุมัติแล้ว · HR และหัวหน้างานไม่เห็นหน้านี้ เว้นแต่ได้รับสิทธิ์ Payroll</p>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      {busy && <p className="card">{busy}</p>}

      <div className="row toolbar">
        <select value={periodId} onChange={(e) => { setPeriodId(e.target.value); setPending(null); setMsg(null) }}>
          <option value="">— เลือกงวด —</option>
          {periods.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.status === 'published' ? 'เผยแพร่แล้ว' : 'ร่าง'})</option>)}
        </select>
      </div>

      <details className="card" open={periods.length === 0}>
        <summary>สร้างงวดใหม่</summary>
        <form onSubmit={createPeriod}>
          <div className="row">
            <label className="check"><input type="radio" checked={newType === 'custom'} onChange={() => setNewType('custom')} /> กำหนดวันเริ่ม–สิ้นสุดเอง (เช่น 26–10, 11–25)</label>
            <label className="check"><input type="radio" checked={newType === 'monthly'} onChange={() => setNewType('monthly')} /> รายเดือน</label>
          </div>
          {newType === 'monthly' ? (
            <label>เดือน<input type="month" value={form.month} onChange={(e) => setForm({ ...form, month: e.target.value })} required /></label>
          ) : (
            <div className="row">
              <label>วันเริ่ม<input type="date" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} required /></label>
              <label>วันสิ้นสุด<input type="date" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} required /></label>
            </div>
          )}
          <div className="row">
            <label>ชื่องวด<input value={form.name} placeholder={newType === 'monthly' && form.month ? monthPeriod(form.month).name : 'เช่น งวด 26 พ.ย.–10 ธ.ค. 2569'} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
            <label>วันที่จ่าย<input type="date" value={form.pay} onChange={(e) => setForm({ ...form, pay: e.target.value })} /></label>
          </div>
          <button className="primary">สร้างงวด</button>
        </form>
      </details>

      {period && (
        <>
          <section className="card">
            <h2>{period.name} <span className={period.status === 'published' ? 'ok small' : 'warn small'}>{period.status === 'published' ? `เผยแพร่แล้ว ${dateText(period.published_at!.slice(0, 10))}` : 'ร่าง (พนักงานยังไม่เห็น)'}</span></h2>
            <p className="muted small">{dateText(period.start_date)} – {dateText(period.end_date)} · วันที่จ่าย {period.pay_date ? dateText(period.pay_date) : '-'}</p>
            <h2>1. นำเข้ายอดจาก Excel/CSV</h2>
            <div className="row">
              <button className="secondary" onClick={() => downloadTemplate('xlsx')}>ดาวน์โหลดแม่แบบ Excel</button>
              <button className="secondary" onClick={() => downloadTemplate('csv')}>ดาวน์โหลดแม่แบบ CSV</button>
            </div>
            <p className="muted small">แม่แบบมีรหัสและชื่อพนักงานที่ยังทำงานอยู่ กรอกยอดทุกช่องที่มีค่า และยอดรวม 3 ช่อง (รวมรายได้ รวมรายการหัก รับสุทธิ) ระบบจับคู่ด้วยรหัสพนักงานและตรวจว่ายอดรวมตรงกับผลรวมรายการ</p>
            {period.status === 'published' && (
              <label>เหตุผลการแก้ไข (งวดนี้เผยแพร่แล้ว ต้องระบุ)<input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="เช่น แก้ค่า OT ของพนักงาน 2 คนที่กรอกผิด" /></label>
            )}
            <label>เลือกไฟล์ (.xlsx หรือ .csv)<input type="file" accept=".xlsx,.csv" onChange={(e) => { chooseFile(e.target.files?.[0]); e.target.value = '' }} disabled={!!busy} /></label>

            {pending && (
              <div className="card">
                <h2>ผลตรวจไฟล์ “{pending.file.name}”</h2>
                {pending.result.summary && (
                  <p>{pending.result.summary.rows} คน · รวมรายได้ {baht(pending.result.summary.total_income)} · รวมหัก {baht(pending.result.summary.total_deduction)} · รับสุทธิ {baht(pending.result.summary.net_pay)}</p>
                )}
                {[...pending.parseNotes].map((n) => <p key={n} className="error small">{n}</p>)}
                {pending.result.errors.length > 0 && (
                  <>
                    <p className="error"><b>พบข้อผิดพลาด {pending.result.errors.length} รายการ แก้ไฟล์แล้วเลือกไฟล์ใหม่ (ยังไม่มีการนำเข้า)</b></p>
                    <table><thead><tr><th>แถวในไฟล์</th><th>คอลัมน์</th><th>ปัญหา</th></tr></thead>
                      <tbody>{pending.result.errors.map((e, i) => <tr key={i}><td>{e.row ?? '-'}</td><td>{e.field ? (LABEL[e.field as keyof typeof LABEL] ?? (e.field === 'reason' ? 'เหตุผลการแก้ไข' : e.field)) : '-'}</td><td className="error">{e.message}</td></tr>)}</tbody></table>
                  </>
                )}
                {pending.result.warnings.length > 0 && (
                  <ul>{pending.result.warnings.map((w, i) => <li key={i} className="warn small">{w.row ? `แถว ${w.row}: ` : ''}{w.message}</li>)}</ul>
                )}
                <div className="row">
                  <button className="secondary" onClick={() => setPending(null)}>ยกเลิก</button>
                  <button className="primary" disabled={!pending.result.ok || !!busy} onClick={confirmImport}>ยืนยันนำเข้า</button>
                </div>
              </div>
            )}
          </section>

          <section className="card">
            <h2>2. ตรวจสลิป ({slips.length} คน)</h2>
            <table>
              <thead><tr><th>รหัส</th><th>ชื่อ</th><th>รวมรายได้</th><th>รวมหัก</th><th>รับสุทธิ</th><th>ฉบับ</th><th>PDF</th><th></th></tr></thead>
              <tbody>
                {slips.map((s) => {
                  const p = byId[s.employee_id]
                  return (
                    <tr key={s.id}>
                      <td>{p?.employee_code}</td><td>{p?.full_name}</td>
                      <td className="num">{baht(s.total_income)}</td><td className="num">{baht(s.total_deduction)}</td><td className="num"><b>{baht(s.net_pay)}</b></td>
                      <td>{s.revision ? `แก้ไขครั้งที่ ${s.revision}` : 'ต้นฉบับ'}</td>
                      <td>{s.pdf_path ? '✓' : <span className="warn">ยังไม่สร้าง</span>}</td>
                      <td><button className="link" onClick={() => setPreview(slipPreviewUrl(company, period, p, s))}>ดูตัวอย่าง</button></td>
                    </tr>
                  )
                })}
                {slips.length > 0 && <tr><td colSpan={2}><b>รวม</b></td><td className="num"><b>{baht(totals.inc)}</b></td><td className="num"><b>{baht(totals.ded)}</b></td><td className="num"><b>{baht(totals.net)}</b></td><td colSpan={3}></td></tr>}
              </tbody>
            </table>
          </section>

          <section className="card">
            <h2>3. เผยแพร่</h2>
            {period.status === 'published' && needPdf === 0
              ? <p className="ok">เผยแพร่ครบแล้ว</p>
              : <button className="primary" disabled={!slips.length || !!busy} onClick={publish}>
                  {period.status === 'published' ? `สร้าง PDF ฉบับแก้ไข (${needPdf}) และเผยแพร่` : 'สร้าง PDF รายคนและเผยแพร่ทั้งงวด'}
                </button>}
            <p className="muted small">เผยแพร่แล้วแก้วันที่งวดไม่ได้ ถ้าต้องแก้ยอด ให้นำเข้าไฟล์ใหม่พร้อมเหตุผล ระบบเก็บฉบับเดิมไว้ในประวัติ</p>
          </section>

          <section className="card">
            <h2>ประวัติการนำเข้า/แก้ไข/เผยแพร่</h2>
            <table>
              <thead><tr><th>เวลา</th><th>การทำงาน</th><th>พนักงาน</th><th>โดย</th><th>หมายเหตุ</th></tr></thead>
              <tbody>{events.map((e) => (
                <tr key={e.id}>
                  <td>{dateText(e.at.slice(0, 10))} {timeText(e.at)}</td>
                  <td>{ACTION[e.action] ?? e.action}</td>
                  <td>{e.employee_id ? byId[e.employee_id]?.full_name : '-'}</td>
                  <td>{e.actor ? byId[e.actor]?.full_name : '-'}</td>
                  <td>{e.note ?? ''}</td>
                </tr>
              ))}</tbody>
            </table>
          </section>
        </>
      )}
      {preview && (
        <div className="lightbox" onClick={() => setPreview(null)} role="dialog">
          <img src={preview} alt="ตัวอย่างสลิป" className="slip-preview" />
        </div>
      )}
    </main>
  )
}
