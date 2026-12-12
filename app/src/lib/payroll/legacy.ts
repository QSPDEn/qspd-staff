// Old-file / opening-balance import: one kind per file, column mapping preview, server-side duplicate checks.
import { cellText } from '../payslip'

export type LegacyKind = 'employees' | 'rates' | 'payroll_history' | 'ytd_openings' | 'diligence_openings'
type Field = { key: string; label: string; aliases?: string[]; required?: boolean; date?: boolean }

export const LEGACY_KINDS: Record<LegacyKind, { title: string; note: string; fields: Field[] }> = {
  employees: {
    title: 'ทะเบียนพนักงาน (HR เท่านั้น)', note: 'เพิ่มเฉพาะรหัสที่ยังไม่มี ไม่แก้ข้อมูลเดิม',
    fields: [
      { key: 'employee_code', label: 'รหัสพนักงาน', aliases: ['รหัส'], required: true },
      { key: 'full_name', label: 'ชื่อ-นามสกุล', aliases: ['ชื่อ', 'ชื่อ-สกุล'], required: true },
      { key: 'department', label: 'แผนก' },
      { key: 'hired_on', label: 'วันเริ่มงาน', date: true },
    ],
  },
  rates: {
    title: 'อัตรารายคน (ชีตฐานเงินเดือน P–W)', note: 'มีอัตราวันมีผลเดียวกันอยู่แล้ว = ข้าม · W ต้องเท่ากับ R+S+T+U+V',
    fields: [
      { key: 'employee_code', label: 'รหัสพนักงาน', aliases: ['รหัส'], required: true },
      { key: 'effective_from', label: 'วันมีผล', required: true, date: true },
      { key: 'monthly_salary', label: 'P เงินเดือน', aliases: ['เงินเดือน', 'เงินเดือน2'] },
      { key: 'daily_wage', label: 'Q รายวัน', aliases: ['รายวัน', 'รายวัน2', 'ค่าแรง'] },
      { key: 'allowance_per_day', label: 'R เบี้ยเลี้ยง', aliases: ['เบี้ยเลี้ยง', 'เบี้ยเลี้ยง2'] },
      { key: 'skill_per_day', label: 'S ค่าทักษะ', aliases: ['ค่าทักษะ', 'ค่าฝีมือ'] },
      { key: 'dirty_amount', label: 'T ค่าสกปรก', aliases: ['ค่าสกปรก'] },
      { key: 'position_amount', label: 'U ค่าตำแหน่ง', aliases: ['ค่าตำแหน่ง'] },
      { key: 'safety_amount', label: 'V ค่าเซฟตี้', aliases: ['ค่าเซฟตี้'] },
      { key: 'extras_total_w', label: 'W รวม', aliases: ['รวม', 'รวมเสริม2'] },
      { key: 'source', label: 'ที่มา' },
    ],
  },
  payroll_history: {
    title: 'ประวัติเงินเดือนที่จ่ายแล้ว', note: 'เก็บยอดที่อนุมัติแล้วตามจริง ไม่คำนวณใหม่ ไม่สร้างการจ่าย ไม่ตัดหนี้ · ซ้ำงวด = ข้าม · ซ้อนงวดที่จ่ายในระบบ = ไม่รับ',
    fields: [
      { key: 'employee_code', label: 'รหัสพนักงาน', aliases: ['รหัส'], required: true },
      { key: 'period_label', label: 'ชื่องวด' },
      { key: 'start_date', label: 'วันเริ่มงวด', required: true, date: true },
      { key: 'end_date', label: 'วันสิ้นสุดงวด', required: true, date: true },
      { key: 'pay_date', label: 'วันที่จ่าย', required: true, date: true },
      { key: 'sso_month', label: 'เดือนประกันสังคม', date: true },
      { key: 'gross_income', label: 'รวมรายได้', required: true },
      { key: 'sso_base', label: 'ฐานประกันสังคม' },
      { key: 'sso', label: 'ประกันสังคม' },
      { key: 'tax', label: 'ภาษี' },
      { key: 'fund_employee', label: 'กองทุน (ลูกจ้าง)' },
      { key: 'other_deductions', label: 'รายการหักอื่นรวม' },
      { key: 'net_pay', label: 'รับสุทธิ', required: true },
    ],
  },
  ytd_openings: {
    title: 'ยอดสะสมยกมา (YTD)', note: 'ยอดรวมถึงวันที่ระบุ ปีละครั้งต่อคน · ถ้ามีการจ่ายในระบบก่อนวันนั้นจะไม่รับ (กันนับซ้ำ)',
    fields: [
      { key: 'employee_code', label: 'รหัสพนักงาน', aliases: ['รหัส'], required: true },
      { key: 'as_of', label: 'ยอดถึงวันที่', required: true, date: true },
      { key: 'income', label: 'รายได้สะสม', required: true },
      { key: 'sso', label: 'ประกันสังคมสะสม' },
      { key: 'tax', label: 'ภาษีสะสม' },
      { key: 'fund_employee', label: 'กองทุนสะสม (ลูกจ้าง)' },
      { key: 'note', label: 'หมายเหตุ' },
    ],
  },
  diligence_openings: {
    title: 'เบี้ยขยัน: จำนวนรอบติดต่อกันยกมา', note: 'รอบอ้างอิง = รอบสุดท้ายที่นับแล้ว (YYYY-MM-01) · มีอยู่แล้ว = ข้าม',
    fields: [
      { key: 'employee_code', label: 'รหัสพนักงาน', aliases: ['รหัส'], required: true },
      { key: 'streak', label: 'จำนวนรอบติดต่อกัน', required: true },
      { key: 'as_of_round', label: 'รอบอ้างอิง', required: true, date: true },
      { key: 'note', label: 'หมายเหตุ' },
    ],
  },
}

const norm = (s: string) => s.replace(/\s+/g, '').replace(/[()]/g, '').toLowerCase()

/** Suggested mapping: header index -> field key (user can change it in the preview). */
export function guessMapping(kind: LegacyKind, headers: string[]): (string | null)[] {
  const used = new Set<string>()
  return headers.map((h) => {
    const n = norm(h)
    const f = LEGACY_KINDS[kind].fields.find((x) => !used.has(x.key) && [x.key, x.label, ...(x.aliases ?? [])].some((a) => norm(a) === n))
    if (f) used.add(f.key)
    return f?.key ?? null
  })
}

/** Accepts YYYY-MM-DD, D/M/YYYY (Buddhist year > 2400 converted), Excel Date. */
export function normalizeDate(v: string): string {
  const s = v.trim()
  if (!s) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const y = Number(s.slice(0, 4))
    return y > 2400 ? `${y - 543}${s.slice(4)}` : s
  }
  if (/^\d{4}-\d{2}$/.test(s)) return normalizeDate(s + '-01')
  const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/)
  if (m) {
    const y = Number(m[3]) > 2400 ? Number(m[3]) - 543 : Number(m[3])
    return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  }
  return s   // the server rejects anything else with a row message
}

export type LegacyRow = { row: number } & Record<string, string | number>

export function buildRows(kind: LegacyKind, table: unknown[][], mapping: (string | null)[]): { rows: LegacyRow[]; missing: string[] } {
  const fields = LEGACY_KINDS[kind].fields
  const missing = fields.filter((f) => f.required && !mapping.includes(f.key)).map((f) => f.label)
  const rows: LegacyRow[] = []
  table.slice(1).forEach((r, i) => {
    const o: LegacyRow = { row: i + 2 }
    let any = false
    mapping.forEach((key, c) => {
      if (!key) return
      const f = fields.find((x) => x.key === key)!
      let v = cellText(r[c])
      if (f.date) v = normalizeDate(v)
      if (v !== '') { o[key] = v; any = true }
    })
    if (any) rows.push(o)
  })
  return { rows, missing }
}
