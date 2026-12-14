// Scanner file readers. All codes and names here are synthetic.
import { describe, expect, it } from 'vitest'
import { cleanText, parseCode, parseDate, parseMinutes, parseScannerWorkbook, parseTime, quickStats, sniffFormat,
  suggestDateFromName, REPORT_HEADER } from '../../src/lib/scanImport'

const d = (s: string) => new Date(`${s}T00:00:00.000Z`)   // read-excel-file gives date cells as UTC midnight

describe('cell readers', () => {
  it('reads 8-digit codes from text or numbers and refuses anything else', () => {
    expect(parseCode('99000001')).toBe('99000001')
    expect(parseCode(99000001)).toBe('99000001')
    expect(parseCode(' 99000001 ')).toBe('99000001')
    expect(() => parseCode('9900001')).toThrow('8 หลัก')
    expect(() => parseCode('E0000001')).toThrow('8 หลัก')
    expect(() => parseCode(null)).toThrow('8 หลัก')
  })
  it('reads times as text, Excel time cells or day fractions', () => {
    expect(parseTime('8:05')).toBe('08:05')
    expect(parseTime('17:30:00')).toBe('17:30')
    expect(parseTime(new Date(Date.UTC(1899, 11, 30, 7, 58)))).toBe('07:58')
    expect(parseTime(0.5)).toBe('12:00')
    expect(parseTime('')).toBeNull()
    expect(parseTime(null)).toBeNull()
    expect(() => parseTime('25:10')).toThrow('เวลาไม่ถูกต้อง')
  })
  it('reads durations as minutes (hours may pass 23)', () => {
    expect(parseMinutes('00:31')).toBe('31')
    expect(parseMinutes('09:17')).toBe('557')
    expect(parseMinutes('120:00')).toBe('7200')
    expect(parseMinutes(null)).toBeNull()
    expect(() => parseMinutes('abc')).toThrow()
  })
  it('reads dates from date cells, serials and D/M/YYYY with Buddhist years', () => {
    expect(parseDate(d('2026-11-26'))).toBe('2026-11-26')
    expect(parseDate(46352)).toBe('2026-11-26')
    expect(parseDate('26/11/2569')).toBe('2026-11-26')
    expect(parseDate('26/11/2026')).toBe('2026-11-26')
    expect(() => parseDate('31/02/2026')).toThrow('วันที่ไม่ถูกต้อง')
    expect(() => parseDate(null)).toThrow('วันที่ไม่ถูกต้อง')
  })
  it('suggests a date from DDMMYYYY in the file name (HR still confirms)', () => {
    expect(suggestDateFromName('Report_04122026.xlsx')).toBe('2026-12-04')
    expect(suggestDateFromName('Report_04122569 (1).xlsx')).toBe('2026-12-04')
    expect(suggestDateFromName('23.26NOV - 10DEC.xls')).toBeNull()
  })
  it('strips scanner padding and the truncation marker', () => {
    expect(cleanText('  สมมุติ  ทดสอบ^')).toBe('สมมุติ ทดสอบ^')
  })
  it('sniffs the real format from the bytes, not the extension', () => {
    expect(sniffFormat(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe('xlsx')
    expect(sniffFormat(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]))).toBe('xls')
    expect(sniffFormat(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBe('unknown')
  })
})

const report = (rows: unknown[][]) => [{ sheet: 'Sheet 1', data: [['รายงาน เข้าออก'], REPORT_HEADER, ...rows] as never }]
const rep = (code: string | number, date: Date | string, inT: string | null, outT: string | null, extra: unknown[] = []) =>
  [code, ' ทดสอบ หนึ่ง', date, '08:30', '17:30', inT, outT, ...extra]

describe('attendance report (รายงาน เข้าออก)', () => {
  it('stores each row as stated, with its own date, and the scanner absent flag as a flag', () => {
    const p = parseScannerWorkbook(report([
      rep('99000001', d('2026-11-26'), '08:19', '17:36', [null, null, null, '09:00', '09:17', null, null, null]),
      rep(99000001, d('2026-11-27'), null, null, [null, null, null, null, null, null, 'Y', null]),
      rep('99000002', d('2026-11-26'), '08:40', null, ['00:10', null, '01:00', null, null, 1.5, null, null]),
    ]), '23.26NOV - 10DEC.xls')
    expect(p.sourceType).toBe('attendance_report')
    expect(p.errors).toEqual([])
    expect(p.dateFrom).toBe('2026-11-26')
    expect(p.dateTo).toBe('2026-11-27')
    expect(p.rows[0]).toMatchObject({ row: 3, code: '99000001', date: '2026-11-26', in_time: '08:19', out_time: '17:36',
      total_minutes: '540', actual_minutes: '557', absent_flag: false, group: 'report_day' })
    expect(p.rows[1]).toMatchObject({ code: '99000001', date: '2026-11-27', in_time: null, absent_flag: true })
    expect(p.rows[2]).toMatchObject({ late_minutes: '10', ot_minutes: '60', ot_count: '1.5' })
    expect(p.rows[0].raw[2]).toBe('2026-11-26T00:00:00.000Z')
    expect(quickStats(p)).toEqual({ rows: 3, people: 2, scannerAbsent: 1, inWithoutOut: 1, days: 2 })
  })
  it('lists every bad row with its sheet row number', () => {
    const p = parseScannerWorkbook(report([
      rep('123', d('2026-11-26'), '08:19', '17:36'),
      rep('99000001', 'x', '08:19', '17:36'),
      rep('99000001', d('2026-11-26'), '08:19', '17:36', [null, null, null, null, null, null, 'N']),
    ]), 'a.xlsx')
    expect(p.errors.map((e) => e.row)).toEqual([3, 4, 5])
    expect(p.errors[2].message).toContain('ช่องขาด')
  })
  it('refuses a file it does not recognise', () => {
    expect(() => parseScannerWorkbook([{ sheet: 'A', data: [['x', 'y']] }], 'a.xlsx')).toThrow('ไม่รู้จักรูปแบบไฟล์')
  })
})

describe('daily summary (Report / Absent / Late)', () => {
  const sheets = [
    { sheet: 'Report', data: [['รหัส', 'ชื่อ', 'เข้า', 'ออก'], [99000001, ' ทดสอบ หนึ่ง^', '07:29', null], [null, null, null, null], ['99000002', 'ทดสอบ สอง', '08:04', '08:10']] },
    { sheet: 'Absent', data: [[1, 99000003, 'ทดสอบ สาม'], [2, '99000004', 'ทดสอบ สี่']] },
    { sheet: 'Late', data: [['แผนก', 'รหัส', 'ชื่อ', 'สาย (นาที)'], ['ฝ่ายทดสอบ', 99000002, '(ทดสอบ สอง) กะ (0)', 'สาย 00:03']] },
  ]
  it('keeps the three sheets apart; Absent means not scanned yet; no date of its own', () => {
    const p = parseScannerWorkbook(sheets as never, 'Report_04122026.xlsx')
    expect(p.sourceType).toBe('daily_summary')
    expect(p.errors).toEqual([])
    expect(p.suggestedDate).toBe('2026-12-04')
    expect(p.dateFrom).toBeNull()
    expect(p.sheetCounts).toEqual({ Report: 2, Absent: 2, Late: 1 })
    expect(p.rows.every((r) => r.date === undefined)).toBe(true)
    expect(p.rows[0]).toMatchObject({ sheet: 'Report', row: 2, kind: 'scanned', code: '99000001', in_time: '07:29', out_time: null })
    expect(p.rows[1].row).toBe(4)
    expect(p.rows.filter((r) => r.kind === 'not_scanned').map((r) => r.code)).toEqual(['99000003', '99000004'])
    expect(p.rows.find((r) => r.kind === 'late')).toMatchObject({ group: 'late', late_minutes: '3', shift_label: '0', department_text: 'ฝ่ายทดสอบ' })
  })
  it('tolerates a missing Absent sheet (warning) and a header row in Absent', () => {
    const p = parseScannerWorkbook([sheets[0], { sheet: 'Absent', data: [['ลำดับ', 'รหัส', 'ชื่อ'], [1, '99000003', 'x']] }] as never, 'r.xlsx')
    expect(p.rows.filter((r) => r.kind === 'not_scanned')).toHaveLength(1)
    expect(p.warnings).toContain('ไม่พบชีต Late')
  })
})
