import { describe, expect, it } from 'vitest'
import { cellText, FIELDS, monthPeriod, parseCsv, rowsFromTable, templateTable, toCsv } from '../../src/lib/payslip'
import { jpegToPdf } from '../../src/lib/pdf'

describe('payslip template and parsing', () => {
  it('round-trips the template through CSV with Thai headers and a BOM', () => {
    const t = templateTable([{ employee_code: '1001', full_name: 'สมชาย, ขยัน' }])
    const csv = toCsv(t)
    expect(csv.startsWith('﻿')).toBe(true)
    const back = parseCsv(csv)
    expect(back[0]).toEqual(FIELDS.map((f) => f.label))
    expect(back[1][1]).toBe('สมชาย, ขยัน')
  })

  it('maps headers by Thai label or key, keeps sheet row numbers and skips empty rows', () => {
    const r = rowsFromTable([
      ['รหัสพนักงาน', 'ค่าแรง / เงินเดือน', 'รวมรายได้', 'รวมรายการหัก', 'รับสุทธิ', 'คอลัมน์แปลก'],
      ['1001', 15000, 15000, 0, 15000, 'x'],
      [null, null, null, null, null, null],
      ['1002', '9,000.50', '9000.50', '0', '9000.50', ''],
    ])
    expect(r.missingHeaders).toEqual([])
    expect(r.unknownHeaders).toEqual(['คอลัมน์แปลก'])
    expect(r.rows.map((x) => x.row)).toEqual([2, 4])
    expect(r.rows[0]).toMatchObject({ employee_code: '1001', base_pay: '15000', net_pay: '15000' })
    expect(r.rows[1].base_pay).toBe('9,000.50')
  })

  it('reports missing required columns', () => {
    expect(rowsFromTable([['รหัสพนักงาน', 'ค่าแรง']]).missingHeaders).toEqual(['รวมรายได้', 'รวมรายการหัก', 'รับสุทธิ'])
  })

  it('removes Excel float noise but keeps real extra decimals for the server to reject', () => {
    expect(cellText(17000.000000000004)).toBe('17000')
    expect(cellText(0.1 + 0.2)).toBe('0.3')
    expect(cellText(12.345)).toBe('12.345')
  })

  it('builds monthly periods', () => {
    expect(monthPeriod('2026-11')).toEqual({ start: '2026-11-01', end: '2026-11-30', name: 'เงินเดือน พฤศจิกายน 2569' })
    expect(monthPeriod('2028-02').end).toBe('2028-02-29')
  })
})

describe('jpegToPdf', () => {
  it('writes a well-formed single-page PDF with a correct xref', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9])
    const pdf = jpegToPdf(jpeg, 10, 20, 'สลิป')
    const text = new TextDecoder('latin1').decode(pdf)
    expect(text.startsWith('%PDF-1.4')).toBe(true)
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true)
    const startxref = Number(text.match(/startxref\n(\d+)/)![1])
    expect(text.slice(startxref, startxref + 4)).toBe('xref')
    const offsets = [...text.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]))
    offsets.forEach((o, i) => expect(text.slice(o, o + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`))
    expect(text).toContain('/Width 10 /Height 20')
  })
})

describe('draft PDF path', () => {
  it('matches the server rule and carries the version id', async () => {
    const { draftPdfPath, DRAFT_PDF_RE } = await import('../../src/lib/payslip')
    const d = { period_id: crypto.randomUUID(), employee_id: crypto.randomUUID(), version_id: crypto.randomUUID() }
    const a = draftPdfPath(d)
    const b = draftPdfPath(d)
    expect(a).toMatch(DRAFT_PDF_RE)
    expect(a).toContain(`/${d.version_id}-`)
    expect(a).not.toBe(b) // never the same object twice: nothing gets overwritten
  })
})
