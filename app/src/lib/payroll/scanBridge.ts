// Fingerprint-scan figures proposed for the payroll worksheet (server: staff.scan_payroll_proposals /
// apply_scan_to_payroll). These helpers only decide how a saved figure relates to the last scan proposal,
// so the screen can say "จากสแกน" or "แก้โดย HR". Nothing here creates absences or deductions.

/** Units the scan can propose. Everything else on the worksheet is typed by payroll. */
export const SCAN_FIELDS = ['days_worked', 'holiday_worked_days', 'ot_hours', 'holiday_work_hours', 'holiday_ot_hours'] as const
export type ScanField = (typeof SCAN_FIELDS)[number]

export type ScanProposal = {
  days_worked: number; ot_hours: number; holiday_work_hours: number; holiday_ot_hours: number
  holiday_worked_days: number; late_days: number; late_minutes: number; early_days: number
  pending_days: number; no_scan_days: number; in_only_days: number; summary_only_days: number; conflict_days: number
  company_holidays: number; scan_rows: number; batches: string[]
}

export type ScanDay = {
  work_date: string; day_type: 'workday' | 'holiday' | 'rest_day' | 'not_employed'
  outcome: Outcome; conflict: boolean; in_time: string | null; out_time: string | null
  late_minutes: number | null; early_minutes: number | null; ot_minutes: number | null; ot_count: number | null
  absent_flag: boolean; worked_days: number; ot_hours: number; holiday_hours: number; holiday_ot_hours: number
  day_status: string | null
}

export type Outcome = 'worked' | 'in_only' | 'no_scan' | 'summary_only' | 'holiday_worked' | 'holiday_partial' | 'holiday' | 'rest_day' | 'not_employed'

export const OUTCOME_LABEL: Record<Outcome, string> = {
  worked: 'มาทำงาน (สแกนเข้า-ออก)',
  in_only: 'สแกนไม่ครบ รอตรวจ',
  no_scan: 'ไม่มีสแกน รอตรวจ (ไม่ใช่ขาดงาน)',
  summary_only: 'มีแค่สรุปรายวัน รอตรวจ',
  holiday_worked: 'ทำงานวันหยุด',
  holiday_partial: 'วันหยุด สแกนไม่ครบ รอตรวจ',
  holiday: 'วันหยุดบริษัท',
  rest_day: 'วันหยุดประจำสัปดาห์',
  not_employed: 'นอกช่วงจ้างงาน',
}
export const PENDING: ReadonlySet<Outcome> = new Set(['in_only', 'no_scan', 'summary_only', 'holiday_partial'])

export type Origin =
  | { kind: 'none' }                                  // never filled from scan
  | { kind: 'scan'; scan: number }                    // saved figure equals the last scan figure
  | { kind: 'edited'; scan: number; saved: number }   // payroll changed it after the fill

const n = (v: unknown) => (v === null || v === undefined || v === '' ? NaN : Number(v))

/** How one saved unit relates to the proposal stored when the scan was last applied. */
export function fieldOrigin(saved: number | null | undefined, stored: Partial<ScanProposal> | null | undefined, field: ScanField): Origin {
  const scan = n(stored?.[field])
  if (!stored || Number.isNaN(scan)) return { kind: 'none' }
  const s = n(saved ?? 0)
  return Math.abs(s - scan) < 0.005 ? { kind: 'scan', scan } : { kind: 'edited', scan, saved: s }
}

/** True when the current scan data no longer matches what was applied (a newer file, a resolved conflict, a cancel). */
export function scanChanged(stored: Partial<ScanProposal> | null | undefined, current: Partial<ScanProposal> | null | undefined): boolean {
  if (!stored || !current) return false
  return [...SCAN_FIELDS, 'pending_days', 'conflict_days'].some((f) => {
    const a = n(stored[f as keyof ScanProposal]); const b = n(current[f as keyof ScanProposal])
    return !(Number.isNaN(a) && Number.isNaN(b)) && !(Math.abs(a - b) < 0.005)
  })
}

/** "3 ชม. 05 นาที" style text for minutes (late / OT minutes are shown, never deducted). */
export function minutesText(m: number | null | undefined): string {
  if (!m) return '—'
  const h = Math.floor(m / 60); const r = m % 60
  return h ? `${h} ชม. ${String(r).padStart(2, '0')} นาที` : `${r} นาที`
}

export type ApplyResult = {
  created: number; updated: number; unchanged: number
  kept_manual: { employee_code: string; field: ScanField; kept: number; scan: number }[]
  guards_skipped: string[]
}

export const FIELD_LABEL: Record<ScanField, string> = {
  days_worked: 'วันมาทำงาน', holiday_worked_days: 'วันทำงานวันหยุด', ot_hours: 'ชม. OT', holiday_work_hours: 'ชม. ทำงานวันหยุด', holiday_ot_hours: 'ชม. OT วันหยุด',
}

/** One Thai sentence summing up a fill, for the message bar. */
export function applySummary(r: ApplyResult): string {
  const parts = [`ดึงจากสแกนแล้ว: เพิ่ม ${r.created} คน · ปรับ ${r.updated} คน · ไม่เปลี่ยน ${r.unchanged} คน`]
  if (r.kept_manual.length) {
    parts.push(`คงค่าที่ HR แก้ไว้ ${r.kept_manual.length} ช่อง (${r.kept_manual.slice(0, 5)
      .map((k) => `${k.employee_code} ${FIELD_LABEL[k.field]} ${k.kept} แทนสแกน ${k.scan}`).join(', ')}${r.kept_manual.length > 5 ? ', …' : ''})`)
  }
  if (r.guards_skipped.length) parts.push(`รปภ. ${r.guards_skipped.length} คน ไม่เติมอัตโนมัติ`)
  return parts.join(' · ')
}
