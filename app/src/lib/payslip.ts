// Payslip fields, import template, file parsing. All amounts are calculated in Excel by payroll;
// this code only moves them. The server (staff.import_payslips) re-checks everything.

export type FieldKey =
  | 'employee_code' | 'full_name' | 'work_days' | 'ot_hours'
  | 'base_pay' | 'ot_pay' | 'allowance' | 'skill_pay' | 'extra_pay' | 'total_income'
  | 'social_security' | 'tax' | 'loan' | 'other_deduction' | 'other_deduction_note' | 'total_deduction'
  | 'net_pay' | 'note'

export type Field = { key: FieldKey; label: string; kind: 'id' | 'info' | 'unit' | 'income' | 'deduction' | 'total' | 'text' }

/** Template column order. Labels are the header row of the template. */
export const FIELDS: Field[] = [
  { key: 'employee_code', label: 'รหัสพนักงาน', kind: 'id' },
  { key: 'full_name', label: 'ชื่อ-นามสกุล', kind: 'info' },
  { key: 'work_days', label: 'วันทำงาน', kind: 'unit' },
  { key: 'ot_hours', label: 'ชั่วโมง OT', kind: 'unit' },
  { key: 'base_pay', label: 'ค่าแรง/เงินเดือน', kind: 'income' },
  { key: 'ot_pay', label: 'ค่าล่วงเวลา (OT)', kind: 'income' },
  { key: 'allowance', label: 'เบี้ยเลี้ยง', kind: 'income' },
  { key: 'skill_pay', label: 'ค่าฝีมือ', kind: 'income' },
  { key: 'extra_pay', label: 'เงินเพิ่ม', kind: 'income' },
  { key: 'total_income', label: 'รวมรายได้', kind: 'total' },
  { key: 'social_security', label: 'ประกันสังคม', kind: 'deduction' },
  { key: 'tax', label: 'ภาษีหัก ณ ที่จ่าย', kind: 'deduction' },
  { key: 'loan', label: 'เงินกู้/เงินเบิก', kind: 'deduction' },
  { key: 'other_deduction', label: 'รายการหักอื่น', kind: 'deduction' },
  { key: 'other_deduction_note', label: 'รายละเอียดรายการหักอื่น', kind: 'text' },
  { key: 'total_deduction', label: 'รวมรายการหัก', kind: 'total' },
  { key: 'net_pay', label: 'รับสุทธิ', kind: 'total' },
  { key: 'note', label: 'หมายเหตุ', kind: 'text' },
]

export const INCOME = FIELDS.filter((f) => f.kind === 'income')
export const DEDUCTIONS = FIELDS.filter((f) => f.kind === 'deduction')
export const LABEL = Object.fromEntries(FIELDS.map((f) => [f.key, f.label])) as Record<FieldKey, string>

const norm = (s: string) => s.replace(/\s+/g, '').replace(/[()]/g, '').toLowerCase()
const HEADER_MAP = new Map<string, FieldKey>()
for (const f of FIELDS) {
  HEADER_MAP.set(norm(f.label), f.key)
  HEADER_MAP.set(norm(f.key), f.key)
}
HEADER_MAP.set(norm('ค่าแรง'), 'base_pay')
HEADER_MAP.set(norm('เงินเดือน'), 'base_pay')
HEADER_MAP.set(norm('OT'), 'ot_pay')
HEADER_MAP.set(norm('ภาษี'), 'tax')
HEADER_MAP.set(norm('เงินกู้'), 'loan')

export type ImportRow = { row: number } & Partial<Record<FieldKey, string>>
export type ParseResult = { rows: ImportRow[]; unknownHeaders: string[]; missingHeaders: string[] }

/** Excel numbers can carry float noise (17000.000000001); snap to 2 decimals only when it is noise. */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') {
    const r = Math.round(v * 100) / 100
    return Math.abs(v - r) < 1e-6 ? String(r) : String(v)
  }
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  return String(v).trim()
}

/** First row = headers (Thai labels or field keys). Empty rows are skipped. Row numbers match the sheet. */
export function rowsFromTable(table: unknown[][]): ParseResult {
  const headerRow = (table[0] ?? []).map((h) => cellText(h))
  const keys = headerRow.map((h) => HEADER_MAP.get(norm(h)) ?? null)
  const unknownHeaders = headerRow.filter((h, i) => h && !keys[i])
  const required: FieldKey[] = ['employee_code', 'total_income', 'total_deduction', 'net_pay']
  const missingHeaders = required.filter((k) => !keys.includes(k)).map((k) => LABEL[k])
  const rows: ImportRow[] = []
  table.slice(1).forEach((cells, i) => {
    const r: ImportRow = { row: i + 2 }
    let any = false
    keys.forEach((k, c) => {
      if (!k) return
      const t = cellText(cells[c])
      if (t !== '') any = true
      r[k] = t
    })
    if (any) rows.push(r)
  })
  return { rows, unknownHeaders, missingHeaders }
}

/** Minimal RFC 4180 CSV parser (quotes, commas, CRLF, UTF-8 BOM). */
export function parseCsv(text: string): string[][] {
  const out: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  const s = text.replace(/^﻿/, '')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++ }
      else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(cell); cell = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++
      row.push(cell); out.push(row); row = []; cell = ''
    } else cell += ch
  }
  if (cell !== '' || row.length) { row.push(cell); out.push(row) }
  return out
}

export function toCsv(table: (string | number)[][]): string {
  const esc = (v: string | number) => {
    const t = String(v)
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t
  }
  return '﻿' + table.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n'
}

export function templateTable(employees: { employee_code: string; full_name: string }[]): (string | number)[][] {
  return [FIELDS.map((f) => f.label), ...employees.map((e) => FIELDS.map((f) => (f.key === 'employee_code' ? e.employee_code : f.key === 'full_name' ? e.full_name : '')))]
}

export async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', buf)
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export const baht = (n: number | string | null | undefined) =>
  n === null || n === undefined || n === '' ? '-' : Number(n).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

const THAI_MONTHS = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม']

/** "2026-11" -> { start: 2026-11-01, end: 2026-11-30, name: "เงินเดือน พฤศจิกายน 2569" } */
export function monthPeriod(ym: string) {
  const [y, m] = ym.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const mm = String(m).padStart(2, '0')
  return { start: `${y}-${mm}-01`, end: `${y}-${mm}-${String(last).padStart(2, '0')}`, name: `เงินเดือน ${THAI_MONTHS[m - 1]} ${y + 543}` }
}

export type Payslip = {
  id: string
  period_id: string
  employee_id: string
  revision: number
  work_days: number | null
  ot_hours: number | null
  base_pay: number; ot_pay: number; allowance: number; skill_pay: number; extra_pay: number
  social_security: number; tax: number; loan: number; other_deduction: number
  other_deduction_note: string | null
  note: string | null
  total_income: number
  total_deduction: number
  net_pay: number
  pdf_path: string | null
  version_id: string
  content_hash: string
}

/** A not-yet-published version (import or revision). Employees never see drafts. */
export type PayslipDraft = Omit<Payslip, 'revision'> & { reason: string | null; updated_at: string }

export type PayPeriod = {
  id: string
  name: string
  period_type: 'monthly' | 'custom'
  start_date: string
  end_date: string
  pay_date: string | null
  status: 'draft' | 'published'
  published_at: string | null
}

/**
 * Storage path of the PDF made for ONE data version. The server only accepts
 * slips/<period>/<employee>/<version_id>-<random>.pdf for the draft's current version_id,
 * and the bucket never lets an existing object be overwritten.
 */
export function draftPdfPath(d: Pick<PayslipDraft, 'period_id' | 'employee_id' | 'version_id'>, random = randomToken()) {
  return `slips/${d.period_id}/${d.employee_id}/${d.version_id}-${random}.pdf`
}

export function randomToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(12))
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

/** Same server regex as staff.attach_draft_pdf / storage policy. */
export const DRAFT_PDF_RE = /^slips\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}-[A-Za-z0-9_-]{6,64}\.pdf$/
