// HR: import fingerprint-scanner files. Choose file -> HR confirms the date(s) -> server check (nothing saved) -> import.
// Rows are stored as the file states them. Nothing here marks anyone absent or changes pay.
import readXlsxFile from 'read-excel-file/browser'
import { useCallback, useEffect, useState } from 'react'
import { sha256Hex } from '../../lib/payslip'
import { parseScannerWorkbook, quickStats, sniffFormat, SOURCE_LABEL, type ParsedFile, type SourceType } from '../../lib/scanImport'
import { supabase } from '../../lib/supabase'
import { errorText } from '../../lib/text'
import { bangkokDate, dateText } from '../../lib/time'

type Tab = 'import' | 'conflicts' | 'batches' | 'day'
type Loaded = { name: string; size: number; sha: string; format: string; parsed: ParsedFile }
type Summary = { rows?: number; people?: number; active?: number; duplicate?: number; pending_conflict?: number; unmatched_codes?: string[]
  scanner_absent_flags?: number; in_without_out?: number; date_from?: string; date_to?: string; data_date?: string | null
  codes_in_earlier_data_but_not_in_this_file?: string[] }
type Result = { ok: boolean; dry_run?: boolean; batch_id?: string; errors: { row: string | null; message: string }[]; summary: Summary }
type Emp = { id: string; employee_code: string; full_name: string }
type Row = { id: string; data_date: string; scanner_code: string; employee_id: string | null; row_group: string; kind: string; sheet: string; row_number: number
  in_time: string | null; out_time: string | null; late_minutes: number | null; ot_minutes: number | null; absent_flag: boolean; state: string
  batch?: { file_name: string } | null }
type Conflict = { id: string; kind: string; origin: 'import' | 'recheck'; differences: Record<string, { existing: unknown; incoming: unknown }>; created_at: string
  existing: Row; incoming: Row }
type Batch = { id: string; source_type: SourceType; file_name: string; data_date: string | null; date_from: string; date_to: string; status: string
  summary: Summary | null; confirmed_at: string; cancelled_at: string | null; cancel_reason: string | null; warnings: string[] }

const FIELD_LABEL: Record<string, string> = {
  kind: 'ชนิด', in_time: 'เข้า', out_time: 'ออก', late_minutes: 'สาย (นาที)', scheduled_in: 'เวลาเข้าตามกะ', scheduled_out: 'เวลาออกตามกะ',
  early_minutes: 'ออกก่อน (นาที)', ot_minutes: 'OT (นาที)', total_minutes: 'เวลารวม (นาที)', actual_minutes: 'เวลาจริง (นาที)',
  ot_count: 'นับ OT', absent_flag: 'โปรแกรมแจ้งขาด', other_text: 'อื่น',
}
const KIND_LABEL: Record<string, string> = { scanned: 'สแกนแล้ว', not_scanned: 'ยังไม่สแกน (ชีต Absent)', late: 'สายตามรายงาน', report_day: 'รายงานเข้าออก' }
const STATE_LABEL: Record<string, string> = { active: 'ใช้งาน', duplicate: 'ซ้ำ', pending_conflict: 'รอ HR ตัดสิน', superseded: 'ถูกแทน',
  rejected: 'HR คงข้อมูลเดิม', cancelled: 'ยกเลิก' }
const hhmm = (t: string | null) => (t ? t.slice(0, 5) : '-')
const show = (v: unknown) => (v === null || v === undefined || v === '' ? '-' : typeof v === 'boolean' ? (v ? 'Y' : '-')
  : typeof v === 'string' && /^\d{2}:\d{2}:\d{2}$/.test(v) ? v.slice(0, 5) : String(KIND_LABEL[String(v)] ?? v))

export function ScanImportPage() {
  const [tab, setTab] = useState<Tab>('import')
  const [emps, setEmps] = useState<Record<string, Emp>>({})
  const [pending, setPending] = useState(0)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const refreshPending = useCallback(async () => {
    const r = await supabase.from('scan_import_conflicts').select('id', { count: 'exact', head: true }).eq('status', 'pending')
    setPending(r.count ?? 0)
  }, [])
  useEffect(() => {
    void (async () => {
      const r = await supabase.from('employees').select('id, employee_code, full_name')
      setEmps(Object.fromEntries(((r.data ?? []) as Emp[]).map((e) => [e.id, e])))
    })()
    void refreshPending()
  }, [refreshPending])
  const name = (id: string | null) => (id && emps[id] ? emps[id].full_name : 'ไม่พบรหัสในทะเบียน')

  return (
    <main className="wide">
      <h1>นำเข้าข้อมูลเครื่องสแกนนิ้ว</h1>
      <p className="muted small">เก็บข้อมูลตามที่ไฟล์ระบุเท่านั้น จับคู่คนด้วยรหัส 8 หลัก ไม่ใช้ชื่อ · ช่อง “ขาด” และชีต Absent เป็นข้อมูลจากโปรแกรมสแกน ไม่ใช่การยืนยันขาดงาน ระบบไม่ตัดขาดหรือหักเงินอัตโนมัติ</p>
      <div className="tabs toolbar">
        {([['import', 'นำเข้าไฟล์'], ['conflicts', `รายการขัดแย้ง${pending ? ` (${pending})` : ''}`], ['batches', 'ประวัติการนำเข้า'], ['day', 'ดูข้อมูลรายวัน']] as [Tab, string][])
          .map(([k, label]) => <button key={k} className={`tab${tab === k ? ' active' : ''}`} onClick={() => { setTab(k); setMsg(null) }}>{label}</button>)}
      </div>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      {tab === 'import' && <ImportTab onDone={(text) => { setMsg({ ok: true, text }); void refreshPending() }} />}
      {tab === 'conflicts' && <ConflictsTab name={name} onChange={refreshPending} setMsg={setMsg} />}
      {tab === 'batches' && <BatchesTab onChange={refreshPending} setMsg={setMsg} />}
      {tab === 'day' && <DayTab name={name} />}
    </main>
  )
}

function ImportTab({ onDone }: { onDone: (text: string) => void }) {
  const [file, setFile] = useState<Loaded | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [dataDate, setDataDate] = useState('')
  const [rangeOk, setRangeOk] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [busy, setBusy] = useState(false)

  const reset = () => { setResult(null) }
  const choose = async (f: File | undefined) => {
    if (!f) return
    setErr(null); setFile(null); setResult(null); setDataDate(''); setRangeOk(false)
    try {
      const buf = await f.arrayBuffer()
      const format = sniffFormat(new Uint8Array(buf.slice(0, 8)))
      if (format === 'xls') throw new Error('ไฟล์นี้เป็น Excel รุ่นเก่า (.xls แบบ 97–2003) ที่หน้าเว็บยังอ่านไม่ได้ ให้เปิดใน Excel แล้ว “บันทึกเป็น” Excel Workbook (.xlsx) แล้วเลือกไฟล์ใหม่')
      if (format !== 'xlsx') throw new Error('ไม่ใช่ไฟล์ Excel')
      const sheets = await readXlsxFile(f)
      const parsed = parseScannerWorkbook(sheets, f.name)
      setFile({ name: f.name, size: f.size, sha: await sha256Hex(buf), format, parsed })
    } catch (e) { setErr(errorText(e)) }
  }

  const p = file?.parsed
  const isReport = p?.sourceType === 'attendance_report'
  const datesConfirmed = p ? (isReport ? rangeOk : /^\d{4}-\d{2}-\d{2}$/.test(dataDate)) : false
  const call = async (dry: boolean) => {
    if (!file || !p) return
    setBusy(true)
    const r = await supabase.rpc('import_scan_file', {
      p_source_type: p.sourceType, p_file_name: file.name, p_file_sha256: file.sha, p_file_size: file.size, p_rows: p.rows,
      p_data_date: isReport ? null : dataDate, p_date_from: isReport ? p.dateFrom : null, p_date_to: isReport ? p.dateTo : null,
      p_file_meta: { format: file.format, ext: file.name.split('.').pop() ?? '' }, p_warnings: p.warnings, p_sheet_counts: p.sheetCounts, p_dry_run: dry,
    })
    setBusy(false)
    if (r.error) { setResult({ ok: false, errors: [{ row: null, message: errorText(r.error) }], summary: {} }); return }
    const res = r.data as Result
    if (!dry && res.ok) {
      const s = res.summary
      onDone(`นำเข้า “${file.name}” แล้ว ${s.rows} แถว: ใช้งาน ${s.active} · ซ้ำ ${s.duplicate} · รอ HR ตัดสิน ${s.pending_conflict}`)
      setFile(null); setResult(null); setDataDate(''); setRangeOk(false)
      return
    }
    setResult(res)
  }

  const stats = p ? quickStats(p) : null
  return (
    <>
      <section className="card">
        <h2>1. เลือกไฟล์จากเครื่องสแกน</h2>
        <p className="muted small">รับ “รายงานเข้าออก” (มีคอลัมน์วันที่) และ “สรุปรายวัน” (ชีต Report/Absent/Late) เป็นไฟล์ .xlsx · ระบบดูชนิดไฟล์จากเนื้อไฟล์ ไม่ใช่นามสกุล · ไฟล์สแกนดิบยังไม่รองรับ (รอไฟล์ตัวอย่าง)</p>
        <input type="file" accept=".xlsx,.xls" onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = '' }} />
        {err && <p className="error">{err}</p>}
      </section>

      {file && p && stats && (
        <section className="card">
          <h2>2. ตรวจไฟล์ “{file.name}”</h2>
          <p><b>{SOURCE_LABEL[p.sourceType]}</b> · {stats.rows} แถว · {stats.people} รหัส{isReport ? ` · ${stats.days} วัน` : ''}
            {' '}· โปรแกรมแจ้งขาด/ยังไม่สแกน {stats.scannerAbsent} · มีเข้าไม่มีออก {stats.inWithoutOut}</p>
          {isReport && <p className="muted small">วันอาทิตย์หรือวันที่ไม่มีในไฟล์ ไม่ได้แปลว่าขาดหรือมาทำงาน</p>}
          {p.warnings.map((w, i) => <p key={i} className="warn small">{w}</p>)}
          {p.errors.length > 0 && (
            <>
              <p className="error"><b>อ่านไฟล์ไม่ผ่าน {p.errors.length} แถว แก้ไฟล์แล้วเลือกใหม่ (ยังไม่มีการนำเข้า)</b></p>
              <table className="small"><thead><tr><th>ชีต</th><th>แถว</th><th>ปัญหา</th></tr></thead>
                <tbody>{p.errors.slice(0, 50).map((e, i) => <tr key={i}><td>{e.sheet || '-'}</td><td>{e.row ?? '-'}</td><td className="error">{e.message}</td></tr>)}</tbody></table>
            </>
          )}

          {p.errors.length === 0 && (
            <>
              <h3>3. HR ยืนยันวันที่ของข้อมูล</h3>
              {isReport ? (
                <label className="check"><input type="checkbox" checked={rangeOk} onChange={(e) => { setRangeOk(e.target.checked); reset() }} />
                  {' '}ตรวจแล้ว ไฟล์นี้เป็นข้อมูลวันที่ <b>{dateText(p.dateFrom!)}</b> ถึง <b>{dateText(p.dateTo!)}</b> จริง</label>
              ) : (
                <div className="row">
                  <label>วันที่ของข้อมูลในไฟล์นี้ (ไฟล์ไม่มีวันที่ HR ต้องระบุ)
                    <input type="date" value={dataDate} max={bangkokDate()} onChange={(e) => { setDataDate(e.target.value); reset() }} /></label>
                  {p.suggestedDate && dataDate !== p.suggestedDate && (
                    <button className="secondary" onClick={() => { setDataDate(p.suggestedDate!); reset() }}>ใช้วันที่จากชื่อไฟล์ {dateText(p.suggestedDate)}</button>
                  )}
                </div>
              )}
              <div className="row toolbar">
                <button className="secondary" disabled={busy || !datesConfirmed} onClick={() => call(true)}>ตรวจกับข้อมูลในระบบ (ยังไม่บันทึก)</button>
              </div>
            </>
          )}

          {result && (
            <div>
              {result.errors.length > 0 && (
                <table className="small"><thead><tr><th>แถว</th><th>ปัญหา</th></tr></thead>
                  <tbody>{result.errors.slice(0, 50).map((e, i) => <tr key={i}><td>{e.row ?? '-'}</td><td className="error">{e.message}</td></tr>)}</tbody></table>
              )}
              {result.ok && (
                <>
                  <p>ถ้านำเข้า: ใช้งานใหม่ <b>{result.summary.active}</b> · ซ้ำกับที่มีอยู่ (ข้าม) <b>{result.summary.duplicate}</b> · ต่างจากที่มีอยู่ (รอ HR ตัดสิน ไม่เขียนทับ) <b>{result.summary.pending_conflict}</b></p>
                  {!!result.summary.unmatched_codes?.length && <p className="warn small">รหัสที่ไม่มีในทะเบียนพนักงาน (เก็บไว้ แต่ยังไม่ผูกกับใคร): {result.summary.unmatched_codes.join(', ')}</p>}
                  {!!result.summary.codes_in_earlier_data_but_not_in_this_file?.length && <p className="warn small">รหัสที่ไฟล์ก่อนหน้าของวันเดียวกันมี แต่ไฟล์นี้ไม่มี (แสดงให้ทราบเท่านั้น): {result.summary.codes_in_earlier_data_but_not_in_this_file.join(', ')}</p>}
                  <button className="primary" disabled={busy || !datesConfirmed} onClick={() => call(false)}>ยืนยันนำเข้า</button>
                </>
              )}
            </div>
          )}
        </section>
      )}
    </>
  )
}

const ROW_COLS = 'id, data_date, scanner_code, employee_id, row_group, kind, sheet, row_number, in_time, out_time, late_minutes, ot_minutes, absent_flag, state, batch:batch_id(file_name)'

function ConflictsTab({ name, onChange, setMsg }: { name: (id: string | null) => string; onChange: () => Promise<void>
  setMsg: (m: { ok: boolean; text: string } | null) => void }) {
  const [items, setItems] = useState<Conflict[] | null>(null)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    const r = await supabase.from('scan_import_conflicts')
      .select(`id, kind, origin, differences, created_at, existing:existing_id(${ROW_COLS}), incoming:incoming_id(${ROW_COLS})`)
      .eq('status', 'pending').order('created_at').limit(200)
    if (r.error) setMsg({ ok: false, text: errorText(r.error) })
    setItems((r.data ?? []) as unknown as Conflict[])
  }, [setMsg])
  useEffect(() => { void load() }, [load])
  const decide = async (c: Conflict, acceptNew: boolean) => {
    setBusy(true)
    const r = await supabase.rpc('resolve_scan_conflict', { p_conflict_id: c.id, p_accept_new: acceptNew, p_note: notes[c.id] ?? null })
    setBusy(false)
    setMsg(r.error ? { ok: false, text: errorText(r.error) } : { ok: true, text: acceptNew ? 'ใช้ข้อมูลที่รอตัดสินแล้ว ข้อมูลที่เคยใช้เก็บไว้เป็น “ถูกแทน” · แถวที่เคยตรงกับข้อมูลนั้นจะขึ้นเป็นรายการตรวจซ้ำให้เลือกอีกครั้ง' : 'คงข้อมูลที่ใช้อยู่แล้ว อีกแถวเก็บไว้เป็น “HR คงข้อมูลเดิม”' })
    await load(); await onChange()
  }
  if (!items) return <p className="muted">กำลังโหลด…</p>
  if (!items.length) return <p className="card ok">ไม่มีรายการรอตัดสิน</p>
  return (
    <section className="card wide">
      <p className="muted small">ไฟล์ที่ส่งซ้ำของวันเดียวกันแต่ค่าต่างกัน ระบบไม่เขียนทับเอง ให้ HR เลือกว่าจะใช้ข้อมูลไหน (เลือกแล้วข้อมูลอีกฝั่งยังเก็บไว้ดูย้อนหลังได้)</p>
      {items.map((c) => (
        <div key={c.id} className="card">
          <p><b>{c.existing.scanner_code}</b> {name(c.existing.employee_id)} · {dateText(c.existing.data_date)} · {KIND_LABEL[c.existing.kind] ?? c.existing.row_group}
            {' '}· <span className={c.kind === 'progression' ? 'muted' : 'warn'}>{c.kind === 'progression' ? 'ข้อมูลเพิ่มขึ้นตามเวลา (เช่น รายงานเย็นมีเวลาออกแล้ว)' : 'ข้อมูลไม่ตรงกัน'}</span></p>
          {c.origin === 'recheck' && <p className="warn small">ตรวจซ้ำ: แถวนี้เคยตรงกับข้อมูลที่ถูกเปลี่ยนไปแล้ว ตอนนี้ไม่ตรงกับข้อมูลที่ใช้อยู่ ระบบจึงให้ HR เลือกอีกครั้ง (ไม่เปลี่ยนเอง)</p>}
          <table className="small"><thead><tr><th></th><th>ที่ใช้อยู่ตอนนี้ ({c.existing.batch?.file_name})</th><th>รอ HR ตัดสิน ({c.incoming.batch?.file_name})</th></tr></thead>
            <tbody>{Object.entries(c.differences).map(([k, v]) => <tr key={k}><td>{FIELD_LABEL[k] ?? k}</td><td>{show(v.existing)}</td><td><b>{show(v.incoming)}</b></td></tr>)}</tbody></table>
          <div className="row toolbar">
            <input placeholder="หมายเหตุ (ถ้ามี)" value={notes[c.id] ?? ''} onChange={(e) => setNotes({ ...notes, [c.id]: e.target.value })} />
            <button className="primary" disabled={busy} onClick={() => decide(c, true)}>ใช้ข้อมูลที่รอตัดสิน</button>
            <button className="secondary" disabled={busy} onClick={() => decide(c, false)}>คงข้อมูลที่ใช้อยู่</button>
          </div>
        </div>
      ))}
    </section>
  )
}

function BatchesTab({ onChange, setMsg }: { onChange: () => Promise<void>; setMsg: (m: { ok: boolean; text: string } | null) => void }) {
  const [items, setItems] = useState<Batch[] | null>(null)
  const [cancelling, setCancelling] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    const r = await supabase.from('scan_import_batches')
      .select('id, source_type, file_name, data_date, date_from, date_to, status, summary, confirmed_at, cancelled_at, cancel_reason, warnings')
      .order('confirmed_at', { ascending: false }).limit(100)
    setItems((r.data ?? []) as Batch[])
  }, [])
  useEffect(() => { void load() }, [load])
  const cancel = async (id: string) => {
    setBusy(true)
    const r = await supabase.rpc('cancel_scan_batch', { p_batch_id: id, p_reason: reason })
    setBusy(false)
    if (r.error) { setMsg({ ok: false, text: errorText(r.error) }); return }
    setMsg({ ok: true, text: 'ยกเลิกชุดนำเข้าแล้ว ข้อมูลยังเก็บไว้ในสถานะ “ยกเลิก” และข้อมูลที่ชุดนี้เคยแทนไว้กลับมาใช้งาน' })
    setCancelling(null); setReason('')
    await load(); await onChange()
  }
  if (!items) return <p className="muted">กำลังโหลด…</p>
  if (!items.length) return <p className="card muted">ยังไม่มีการนำเข้า</p>
  return (
    <section className="card wide">
      <table className="small">
        <thead><tr><th>นำเข้าเมื่อ</th><th>ไฟล์</th><th>ชนิด</th><th>วันที่ข้อมูล</th><th>แถว</th><th>ใช้งาน/ซ้ำ/รอตัดสิน</th><th>สถานะ</th><th></th></tr></thead>
        <tbody>{items.map((b) => (
          <tr key={b.id}>
            <td>{new Date(b.confirmed_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })}</td>
            <td>{b.file_name}</td>
            <td>{b.source_type === 'attendance_report' ? 'รายงานเข้าออก' : 'สรุปรายวัน'}</td>
            <td>{b.date_from === b.date_to ? dateText(b.date_from) : `${dateText(b.date_from)} – ${dateText(b.date_to)}`}</td>
            <td>{b.summary?.rows}</td>
            <td>{b.summary?.active}/{b.summary?.duplicate}/{b.summary?.pending_conflict}</td>
            <td>{b.status === 'cancelled' ? <span className="muted">ยกเลิก: {b.cancel_reason}</span> : 'ใช้งาน'}</td>
            <td>{b.status === 'confirmed' && (cancelling === b.id ? (
              <span className="row">
                <input placeholder="เหตุผล (อย่างน้อย 5 ตัวอักษร)" value={reason} onChange={(e) => setReason(e.target.value)} />
                <button className="danger" disabled={busy || reason.trim().length < 5} onClick={() => cancel(b.id)}>ยืนยันยกเลิก</button>
                <button className="secondary" onClick={() => { setCancelling(null); setReason('') }}>ไม่ยกเลิก</button>
              </span>
            ) : <button className="secondary" onClick={() => { setCancelling(b.id); setReason('') }}>ยกเลิกชุดนี้</button>)}</td>
          </tr>
        ))}</tbody>
      </table>
      <p className="muted small">ยกเลิกได้เฉพาะชุดที่ไม่มีวันที่อยู่ในงวดค่าจ้างที่ปิด จ่าย หรือเผยแพร่สลิปแล้ว · ยกเลิกแล้วนำเข้าไฟล์เดิมใหม่ได้ (เช่น ใส่วันที่ผิด)</p>
    </section>
  )
}

function DayTab({ name }: { name: (id: string | null) => string }) {
  const [day, setDay] = useState(bangkokDate())
  const [rows, setRows] = useState<Row[] | null>(null)
  useEffect(() => {
    void (async () => {
      const r = await supabase.from('scan_import_rows').select(ROW_COLS).eq('data_date', day).in('state', ['active', 'pending_conflict'])
        .order('scanner_code').order('row_group')
      setRows((r.data ?? []) as unknown as Row[])
    })()
  }, [day])
  return (
    <section className="card wide">
      <div className="row toolbar"><label>วันที่ <input type="date" value={day} onChange={(e) => setDay(e.target.value)} /></label></div>
      {!rows ? <p className="muted">กำลังโหลด…</p> : !rows.length ? <p className="muted">ไม่มีข้อมูลนำเข้าของวันนี้</p> : (
        <table className="small">
          <thead><tr><th>รหัส</th><th>ชื่อ (จากทะเบียน)</th><th>ที่มา</th><th>เข้า</th><th>ออก</th><th>สาย</th><th>OT</th><th>หมายเหตุ</th><th>สถานะ</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              <td>{r.scanner_code}</td><td>{name(r.employee_id)}</td>
              <td>{KIND_LABEL[r.kind]}{r.sheet ? ` (${r.sheet})` : ''}</td>
              <td>{hhmm(r.in_time)}</td><td>{hhmm(r.out_time)}</td>
              <td>{r.late_minutes ?? '-'}</td><td>{r.ot_minutes ?? '-'}</td>
              <td>{r.absent_flag ? <span className="warn">โปรแกรมสแกนแจ้งขาด (ยังไม่ยืนยัน)</span> : r.kind === 'not_scanned' ? <span className="warn">ยังไม่สแกนตอนออกรายงาน</span> : ''}</td>
              <td>{STATE_LABEL[r.state] ?? r.state}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </section>
  )
}
