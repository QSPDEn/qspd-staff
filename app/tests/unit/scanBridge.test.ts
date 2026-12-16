import { describe, expect, it } from 'vitest'
import { applySummary, fieldOrigin, minutesText, scanChanged, PENDING, OUTCOME_LABEL } from '../../src/lib/payroll'

describe('scan figures on the payroll worksheet', () => {
  const stored = { days_worked: 12, ot_hours: 3.5, holiday_work_hours: 8, holiday_ot_hours: 0, pending_days: 1, conflict_days: 0 }

  it('says a figure still comes from the scan when it equals the last fill', () => {
    expect(fieldOrigin(12, stored, 'days_worked')).toEqual({ kind: 'scan', scan: 12 })
    expect(fieldOrigin(3.5, stored, 'ot_hours')).toEqual({ kind: 'scan', scan: 3.5 })
  })
  it('says HR edited a figure that differs from the last fill, and keeps the scan value to compare', () => {
    expect(fieldOrigin(11, stored, 'days_worked')).toEqual({ kind: 'edited', scan: 12, saved: 11 })
    expect(fieldOrigin(0, stored, 'holiday_work_hours')).toEqual({ kind: 'edited', scan: 8, saved: 0 })
  })
  it('has no origin when the person was never filled from scan', () => {
    expect(fieldOrigin(5, null, 'days_worked')).toEqual({ kind: 'none' })
    expect(fieldOrigin(5, {}, 'days_worked')).toEqual({ kind: 'none' })
  })
  it('detects scan data that changed after the fill (including new pending days)', () => {
    expect(scanChanged(stored, { ...stored })).toBe(false)
    expect(scanChanged(stored, { ...stored, ot_hours: 4 })).toBe(true)
    expect(scanChanged(stored, { ...stored, pending_days: 0 })).toBe(true)
    expect(scanChanged(null, stored)).toBe(false)
  })
  it('never labels a missing scan as an absence', () => {
    expect(PENDING.has('no_scan')).toBe(true)
    expect(OUTCOME_LABEL.no_scan).toContain('ไม่ใช่ขาดงาน')
    expect(Object.values(OUTCOME_LABEL).some((l) => l === 'ขาดงาน')).toBe(false)
  })
  it('formats minutes for display only', () => {
    expect(minutesText(0)).toBe('—')
    expect(minutesText(21)).toBe('21 นาที')
    expect(minutesText(185)).toBe('3 ชม. 05 นาที')
  })
  it('sums up a fill, naming kept HR edits and skipped guards', () => {
    const t = applySummary({ created: 30, updated: 2, unchanged: 1, guards_skipped: ['99000099'],
      kept_manual: [{ employee_code: '99000001', field: 'days_worked', kept: 4, scan: 3 }] })
    expect(t).toContain('เพิ่ม 30 คน')
    expect(t).toContain('99000001 วันมาทำงาน 4 แทนสแกน 3')
    expect(t).toContain('รปภ. 1 คน')
  })
})
