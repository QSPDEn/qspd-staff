// Import old files / opening balances: choose kind, map columns, preview server checks, then confirm.
import { readSheet } from 'read-excel-file/browser'
import { useState } from 'react'
import { buildRows, guessMapping, LEGACY_KINDS, type LegacyKind, type LegacyRow } from '../../../lib/payroll/legacy'
import { parseCsv, sha256Hex } from '../../../lib/payslip'
import { supabase } from '../../../lib/supabase'
import { errorText } from '../../../lib/text'

type Result = { ok: boolean; errors: { row: string | null; message: string }[]; warnings: { row: string | null; message: string }[]
  summary: { rows?: number; new?: number; duplicates?: number; totals?: Record<string, number> } }
type Loaded = { name: string; sha: string; table: unknown[][]; mapping: (string | null)[] }

export function LegacyTab({ isHr }: { isHr: boolean }) {
  const [kind, setKind] = useState<LegacyKind>('payroll_history')
  const [file, setFile] = useState<Loaded | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const spec = LEGACY_KINDS[kind]
  const built = file ? buildRows(kind, file.table, file.mapping) : null

  const choose = async (f: File | undefined) => {
    if (!f) return
    setMsg(null); setResult(null)
    try {
      const buf = await f.arrayBuffer()
      const table = f.name.toLowerCase().endsWith('.csv') ? parseCsv(new TextDecoder('utf-8').decode(buf)) : await readSheet(f)
      const headers = (table[0] ?? []).map((h) => String(h ?? ''))
      setFile({ name: f.name, sha: await sha256Hex(buf), table: table as unknown[][], mapping: guessMapping(kind, headers) })
    } catch (e) { setMsg({ ok: false, text: errorText(e) }) }
  }
  const call = async (dry: boolean, rows: LegacyRow[]) => {
    setBusy(true)
    const r = await supabase.rpc('import_legacy', { p_kind: kind, p_rows: rows, p_file_name: file!.name, p_file_sha256: file!.sha, p_dry_run: dry })
    setBusy(false)
    if (r.error) return setMsg({ ok: false, text: errorText(r.error) })
    const res = r.data as Result
    setResult(res)
    if (!dry) { setMsg({ ok: true, text: `นำเข้าแล้ว ${res.summary.new ?? 0} แถว (ข้ามซ้ำ ${res.summary.duplicates ?? 0})` }); setFile(null); setResult(null) }
  }

  return (
    <>
      {msg && <p className={msg.ok ? 'ok card' : 'error card'}>{msg.text}</p>}
      <section className="card">
        <h2>นำเข้าข้อมูลเก่า / ยอดยกมา</h2>
        <p className="muted small">แยกไฟล์ตามประเภท ระบบตรวจไฟล์ซ้ำ (SHA-256) และแถวซ้ำ ข้อมูลที่จ่ายแล้วไม่สร้างการจ่ายใหม่ ไม่ตัดหนี้ซ้ำ และไม่นับยอดสะสมซ้ำ</p>
        <div className="row">
          <select value={kind} onChange={(e) => { setKind(e.target.value as LegacyKind); setFile(null); setResult(null) }}>
            {(Object.keys(LEGACY_KINDS) as LegacyKind[]).filter((k) => k !== 'employees' || isHr).map((k) => <option key={k} value={k}>{LEGACY_KINDS[k].title}</option>)}
          </select>
          <input type="file" accept=".xlsx,.csv" onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = '' }} />
        </div>
        <p className="small">{spec.note}</p>
        <p className="muted small">คอลัมน์: {spec.fields.map((f) => f.label + (f.required ? ' *' : '')).join(' · ')}</p>
      </section>

      {file && built && (
        <section className="card wide">
          <h2>จับคู่คอลัมน์ “{file.name}”</h2>
          <table className="small"><thead><tr>{(file.table[0] ?? []).map((h, i) => <th key={i}>{String(h ?? '')}<br />
            <select value={file.mapping[i] ?? ''} onChange={(e) => { const m = [...file.mapping]; m[i] = e.target.value || null; setFile({ ...file, mapping: m }); setResult(null) }}>
              <option value="">(ไม่ใช้)</option>{spec.fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}</select></th>)}</tr></thead>
            <tbody>{file.table.slice(1, 6).map((r, i) => <tr key={i}>{(file.table[0] ?? []).map((_, c) => <td key={c}>{String(r[c] ?? '')}</td>)}</tr>)}</tbody></table>
          <p className="small">{built.rows.length} แถวข้อมูล{built.missing.length ? <span className="error"> · ยังไม่ได้จับคู่คอลัมน์ที่ต้องมี: {built.missing.join(', ')}</span> : ''}</p>
          <button className="secondary" disabled={busy || built.missing.length > 0} onClick={() => call(true, built.rows)}>ตรวจ (ยังไม่บันทึก)</button>
          {result && (
            <div>
              <p>รวม {result.summary.rows} แถว · ใหม่ {result.summary.new} · ซ้ำ (ข้าม) {result.summary.duplicates}
                {result.summary.totals && Object.values(result.summary.totals).some((v) => Number(v) !== 0) && ` · ยอดรวม: ${Object.entries(result.summary.totals).map(([k, v]) => `${k} ${Number(v).toLocaleString('th-TH')}`).join(' · ')}`}</p>
              {result.errors.length > 0 && <table className="small"><thead><tr><th>แถว</th><th>ปัญหา</th></tr></thead><tbody>{result.errors.map((e, i) => <tr key={i}><td>{e.row ?? '-'}</td><td className="error">{e.message}</td></tr>)}</tbody></table>}
              {result.warnings.length > 0 && <ul>{result.warnings.map((w, i) => <li key={i} className="warn small">แถว {w.row}: {w.message}</li>)}</ul>}
              <button className="primary" disabled={busy || !result.ok} onClick={() => call(false, built.rows)}>ยืนยันนำเข้า</button>
            </div>
          )}
        </section>
      )}
    </>
  )
}
