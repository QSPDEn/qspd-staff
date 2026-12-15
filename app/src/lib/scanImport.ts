// Readers for the fingerprint scanner's Excel exports (ported from the old Django attendance_import parsers).
//
// Two source types, kept apart:
//  * attendance_report  "รายงาน เข้าออก": title row, then header รหัส ชื่อ วันที่ เวลาเข้า เวลาออก ลงเข้า ลงออก สาย ออกก่อน OT
//                        เวลารวม เวลาจริง นับ OT ขาด อื่น, one row per person per listed date. Every figure is what the
//                        scanner software computed; "ขาด"=Y is its flag only (it also flags public holidays).
//  * daily_summary      sheets Report (รหัส ชื่อ เข้า ออก), Absent (no header: ลำดับ รหัส ชื่อ = not scanned yet when the
//                        report ran) and Late (แผนก รหัส ชื่อ "สาย HH:MM"). No date column: HR must type the date.
// Neither is a raw scan log, so nothing here creates scan events. People are matched by the 8-digit code only.

export type SourceType = 'attendance_report' | 'daily_summary'
export type RowGroup = 'presence' | 'late' | 'report_day'
export type RowKind = 'scanned' | 'not_scanned' | 'late' | 'report_day'
type Cell = string | number | boolean | Date | null | undefined

export type ScanRow = {
  sheet: string
  row: number
  group: RowGroup
  kind: RowKind
  code: string
  date?: string                // attendance report only (YYYY-MM-DD); a daily summary gets HR's date on the server
  in_time?: string | null
  out_time?: string | null
  scheduled_in?: string | null
  scheduled_out?: string | null
  late_minutes?: string | null
  early_minutes?: string | null
  ot_minutes?: string | null
  total_minutes?: string | null
  actual_minutes?: string | null
  ot_count?: string | null
  absent_flag?: boolean
  other_text?: string
  late_raw?: string
  department_text?: string
  shift_label?: string
  raw: (string | number | boolean | null)[]
}

export type Issue = { sheet: string; row: number | null; message: string }
export type ParsedFile = {
  sourceType: SourceType
  rows: ScanRow[]
  errors: Issue[]
  warnings: string[]
  sheetCounts: Record<string, number>
  dateFrom: string | null
  dateTo: string | null
  suggestedDate: string | null
}
export type SheetIn = { sheet: string; data: Cell[][] }

export const SOURCE_LABEL: Record<SourceType, string> = {
  attendance_report: 'รายงานเข้าออก (มีวันที่ในไฟล์)',
  daily_summary: 'สรุปรายวัน Report/Absent/Late (ไม่มีวันที่ในไฟล์)',
}

export const REPORT_HEADER = ['รหัส', 'ชื่อ', 'วันที่', 'เวลาเข้า', 'เวลาออก', 'ลงเข้า', 'ลงออก', 'สาย', 'ออกก่อน',
  'OT', 'เวลารวม', 'เวลาจริง', 'นับ OT', 'ขาด', 'อื่น']

/** What the first bytes say: real .xlsx (zip), old Excel 97-2003 .xls (OLE2), or something else. */
export function sniffFormat(bytes: Uint8Array): 'xlsx' | 'xls' | 'unknown' {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'xlsx'
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return 'xls'
  return 'unknown'
}

/** Removes the scanner's padding (U+2002 and other spaces) and the "^" truncation marker. */
export function cleanText(v: Cell): string {
  if (v === null || v === undefined) return ''
  if (v instanceof Date) return v.toISOString()
  return String(v).replace(/\p{Zs}/gu, ' ').replace(/\s+/g, ' ').trim()
}

function rawCell(v: Cell): string | number | boolean | null {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return v.toISOString()
  return v
}

export function parseCode(v: Cell): string {
  let t: string
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) throw new Error(`รหัสไม่ถูกต้อง: ${v}`)
    t = String(v)
  } else t = cleanText(v)
  if (!/^\d{8}$/.test(t)) throw new Error(`รหัสต้องเป็นตัวเลข 8 หลัก: ${t || '(ว่าง)'}`)
  return t
}

const pad = (n: number) => String(n).padStart(2, '0')

/** "HH:MM" text, an Excel time cell (Date) or a day fraction -> "HH:MM"; blank -> null. */
export function parseTime(v: Cell): string | null {
  if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) return null
  if (v instanceof Date) return `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}`
  if (typeof v === 'number' && v >= 0 && v < 1) {
    const m = Math.round(v * 24 * 60)
    return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`
  }
  const m = /^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*$/.exec(String(v))
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`เวลาไม่ถูกต้อง: ${String(v)}`)
  return `${pad(Number(m[1]))}:${m[2]}`
}

/** A duration "HH:MM" (hours may exceed 23) -> whole minutes as text; blank -> null. */
export function parseMinutes(v: Cell): string | null {
  const t = cleanText(v)
  if (!t) return null
  const m = /^(\d{1,3}):(\d{2})$/.exec(t)
  if (!m) throw new Error(`ช่วงเวลาไม่ถูกต้อง: ${t}`)
  return String(Number(m[1]) * 60 + Number(m[2]))
}

function parseDecimal(v: Cell): string | null {
  if (typeof v === 'number') return String(v)
  const t = cleanText(v)
  if (!t) return null
  if (!/^-?\d+(\.\d+)?$/.test(t)) throw new Error(`ตัวเลขไม่ถูกต้อง: ${t}`)
  return t
}

const iso = (y: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) throw new Error(`วันที่ไม่ถูกต้อง: ${d}/${m}/${y}`)
  return `${y}-${pad(m)}-${pad(d)}`
}

/** Date cell (read as UTC midnight), Excel serial number, or "D/M/YYYY" (Buddhist year converted) -> YYYY-MM-DD. */
export function parseDate(v: Cell): string {
  if (v instanceof Date) return iso(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate())
  if (typeof v === 'number' && v > 1) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86_400_000)
    return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
  }
  const t = cleanText(v)
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t)
  if (m) {
    let y = Number(m[3])
    if (y > 2400) y -= 543
    return iso(y, Number(m[2]), Number(m[1]))
  }
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t)
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]))
  throw new Error(`วันที่ไม่ถูกต้อง: ${t || '(ว่าง)'}`)
}

/** Report_04122026.xlsx -> 2026-12-04 (DDMMYYYY, Buddhist year converted). Only a suggestion: HR confirms. */
export function suggestDateFromName(name: string): string | null {
  for (const m of name.matchAll(/(?<!\d)(\d{2})(\d{2})(\d{4})(?!\d)/g)) {
    let y = Number(m[3])
    if (y > 2400) y -= 543
    try { return iso(y, Number(m[2]), Number(m[1])) } catch { /* try the next match */ }
  }
  return null
}

const blank = (cells: Cell[]) => cells.every((c) => cleanText(c) === '')
const findSheet = (sheets: SheetIn[], name: string) => sheets.find((s) => s.sheet.trim().toLowerCase() === name.toLowerCase())

function parseDailySummary(sheets: SheetIn[], fileName: string): ParsedFile | null {
  const report = findSheet(sheets, 'Report')
  if (!report) return null
  const head = (report.data[0] ?? []).slice(0, 4).map(cleanText)
  if (head.join('|') !== 'รหัส|ชื่อ|เข้า|ออก') return null
  const rows: ScanRow[] = []
  const errors: Issue[] = []
  const warnings: string[] = []
  const counts: Record<string, number> = { Report: 0, Absent: 0, Late: 0 }

  report.data.slice(1).forEach((r, i) => {
    const cells = [...r, null, null, null, null].slice(0, 4)
    if (blank(cells)) return
    const row = i + 2
    try {
      rows.push({ sheet: 'Report', row, group: 'presence', kind: 'scanned', code: parseCode(cells[0]),
        in_time: parseTime(cells[2]), out_time: parseTime(cells[3]), raw: cells.map(rawCell) })
      counts.Report++
    } catch (e) { errors.push({ sheet: 'Report', row, message: (e as Error).message }) }
  })

  const absent = findSheet(sheets, 'Absent')
  if (!absent) warnings.push('ไม่พบชีต Absent')
  else absent.data.forEach((r, i) => {
    const cells = [...r, null, null, null].slice(0, 3)
    if (blank(cells)) return
    const row = i + 1
    if (row === 1 && !/^\d+$/.test(cleanText(cells[1]))) return   // tolerate a header row
    try {
      rows.push({ sheet: 'Absent', row, group: 'presence', kind: 'not_scanned', code: parseCode(cells[1]), raw: cells.map(rawCell) })
      counts.Absent++
    } catch (e) { errors.push({ sheet: 'Absent', row, message: (e as Error).message }) }
  })

  const late = findSheet(sheets, 'Late')
  if (!late) warnings.push('ไม่พบชีต Late')
  else if (late.data.length > 0) {
    const h = (late.data[0] ?? []).slice(0, 3).map(cleanText)
    if (h.join('|') !== 'แผนก|รหัส|ชื่อ') errors.push({ sheet: 'Late', row: 1, message: 'หัวตารางชีต Late ไม่ตรงรูปแบบ (แผนก, รหัส, ชื่อ, สาย)' })
    else late.data.slice(1).forEach((r, i) => {
      const cells = [...r, null, null, null, null].slice(0, 4)
      if (blank(cells)) return
      const row = i + 2
      try {
        const lateText = cleanText(cells[3])
        const m = /(\d{1,3}):(\d{2})/.exec(lateText)
        if (!m) throw new Error(`ค่าสายไม่ถูกต้อง: ${lateText || '(ว่าง)'}`)
        const shift = /กะ\s*\(([^)]*)\)\s*$/.exec(cleanText(cells[2]))
        rows.push({ sheet: 'Late', row, group: 'late', kind: 'late', code: parseCode(cells[1]),
          late_minutes: String(Number(m[1]) * 60 + Number(m[2])), late_raw: lateText,
          department_text: cleanText(cells[0]), shift_label: shift ? shift[1].trim() : '', raw: cells.map(rawCell) })
        counts.Late++
      } catch (e) { errors.push({ sheet: 'Late', row, message: (e as Error).message }) }
    })
  }
  const other = sheets.map((s) => s.sheet).filter((n) => !['report', 'absent', 'late'].includes(n.trim().toLowerCase()))
  if (other.length) warnings.push(`มีชีตที่ไม่ได้อ่าน: ${other.join(', ')}`)
  return { sourceType: 'daily_summary', rows, errors, warnings, sheetCounts: counts, dateFrom: null, dateTo: null,
    suggestedDate: suggestDateFromName(fileName) }
}

function parseAttendanceReport(sheets: SheetIn[]): ParsedFile | null {
  const sheet = sheets[0]
  if (!sheet) return null
  const headerAt = sheet.data.slice(0, 10).findIndex((r) => r.slice(0, 7).map(cleanText).join('|') === REPORT_HEADER.slice(0, 7).join('|'))
  if (headerAt < 0) return null
  const header = sheet.data[headerAt].map(cleanText)
  const warnings: string[] = []
  if (header.slice(0, REPORT_HEADER.length).join('|') !== REPORT_HEADER.join('|')) warnings.push(`หัวตารางต่างจากไฟล์ตัวอย่าง: ${header.join(', ')}`)
  if (sheets.length > 1) warnings.push(`อ่านเฉพาะชีตแรก (${sheet.sheet}) ไม่ได้อ่าน: ${sheets.slice(1).map((s) => s.sheet).join(', ')}`)
  const rows: ScanRow[] = []
  const errors: Issue[] = []
  sheet.data.slice(headerAt + 1).forEach((r, i) => {
    const c = [...r, ...Array(REPORT_HEADER.length).fill(null)].slice(0, REPORT_HEADER.length) as Cell[]
    if (blank(c)) return
    const row = headerAt + i + 2
    try {
      const absent = cleanText(c[13]).toUpperCase()
      if (absent !== '' && absent !== 'Y') throw new Error(`ค่าช่องขาดไม่รู้จัก: ${absent}`)
      rows.push({ sheet: '', row, group: 'report_day', kind: 'report_day', code: parseCode(c[0]), date: parseDate(c[2]),
        scheduled_in: parseTime(c[3]), scheduled_out: parseTime(c[4]), in_time: parseTime(c[5]), out_time: parseTime(c[6]),
        late_minutes: parseMinutes(c[7]), early_minutes: parseMinutes(c[8]), ot_minutes: parseMinutes(c[9]),
        total_minutes: parseMinutes(c[10]), actual_minutes: parseMinutes(c[11]), ot_count: parseDecimal(c[12]),
        absent_flag: absent === 'Y', other_text: cleanText(c[14]), raw: c.map(rawCell) })
    } catch (e) { errors.push({ sheet: '', row, message: (e as Error).message }) }
  })
  const dates = rows.map((r) => r.date!).sort()
  return { sourceType: 'attendance_report', rows, errors, warnings, sheetCounts: { rows: rows.length },
    dateFrom: dates[0] ?? null, dateTo: dates[dates.length - 1] ?? null, suggestedDate: null }
}

/** Recognises the file by its sheets and headers; throws a Thai message when it is neither format. */
export function parseScannerWorkbook(sheets: SheetIn[], fileName: string): ParsedFile {
  const parsed = parseDailySummary(sheets, fileName) ?? parseAttendanceReport(sheets)
  if (!parsed) throw new Error('ไม่รู้จักรูปแบบไฟล์: ไม่พบชีต Report (รหัส/ชื่อ/เข้า/ออก) และไม่พบหัวตารางรายงานเข้าออก (รหัส/ชื่อ/วันที่/เวลาเข้า/เวลาออก/ลงเข้า/ลงออก)')
  if (parsed.rows.length === 0 && parsed.errors.length === 0) parsed.errors.push({ sheet: '', row: null, message: 'ไม่มีแถวข้อมูล' })
  return parsed
}

/** Counts shown before the server preview. */
export function quickStats(p: ParsedFile) {
  const codes = new Set(p.rows.map((r) => r.code))
  return {
    rows: p.rows.length,
    people: codes.size,
    scannerAbsent: p.rows.filter((r) => r.absent_flag || r.kind === 'not_scanned').length,
    inWithoutOut: p.rows.filter((r) => r.in_time && !r.out_time && r.kind !== 'late').length,
    days: new Set(p.rows.map((r) => r.date ?? '')).size,
  }
}
