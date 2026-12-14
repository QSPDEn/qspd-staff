import { jpegToPdf } from './pdf'
import { baht, DEDUCTIONS, INCOME, type PayPeriod, type Payslip } from './payslip'

export type SlipPerson = { employee_code: string; full_name: string; department: string | null }

// A4 at 150 dpi. Text is drawn by the browser, so Thai vowels and tone marks are shaped correctly.
const W = 1240
const H = 1754
// Same self-hosted font as the rest of the app (src/fonts.ts ships 400/500/600 only), so the slip looks the
// same on every computer. The others are only used if the bundled font cannot be loaded.
const FONT = '"Noto Sans Thai","Leelawadee UI","Tahoma",sans-serif'
const WEIGHTS = [400, 600] as const

// A canvas does not download web fonts by itself: text drawn before the font has loaded silently uses the
// fallback. Request every weight the slip uses, for both the Thai and the Latin/digit files, as soon as this
// module is imported, and wait for it before drawing a PDF.
const SAMPLE = 'สลิปเงินเดือน ก่ำ ฤทธิ์ 0123456789 ,.-/ ABC abc'
let fontsReady: Promise<unknown> | null = null
export function slipFontsReady(): Promise<unknown> {
  if (typeof document === 'undefined' || !document.fonts) return Promise.resolve()
  fontsReady ??= Promise.all(WEIGHTS.map((w) => document.fonts.load(`${w} 26px "Noto Sans Thai"`, SAMPLE))).catch(() => undefined)
  return fontsReady
}
slipFontsReady()

const thDate = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('th-TH', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${iso}T00:00:00Z`)) : '-'

export function drawSlip(canvas: HTMLCanvasElement, company: string, period: PayPeriod, person: SlipPerson, s: Payslip) {
  canvas.width = W
  canvas.height = H
  const c = canvas.getContext('2d')!
  c.fillStyle = '#fff'
  c.fillRect(0, 0, W, H)
  c.fillStyle = '#111'
  c.textBaseline = 'alphabetic'
  const text = (t: string, x: number, y: number, size = 26, weight = 400, align: CanvasTextAlign = 'left', color = '#111') => {
    c.font = `${weight} ${size}px ${FONT}`
    c.textAlign = align
    c.fillStyle = color
    c.fillText(t, x, y)
  }
  const line = (x1: number, y1: number, x2: number, y2: number, w = 2, color = '#333') => {
    c.strokeStyle = color
    c.lineWidth = w
    c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke()
  }
  const L = 90
  const R = W - 90
  let y = 130
  text(company, L, y, 44, 600)
  text('สลิปเงินเดือน / ใบแจ้งรายได้', R, y, 34, 600, 'right')
  y += 50
  text(period.name, R, y, 26, 400, 'right', '#444')
  y += 30
  line(L, y, R, y, 3)

  y += 60
  const kv = (k: string, v: string, x: number, yy: number) => { text(k, x, yy, 24, 400, 'left', '#555'); text(v, x + 210, yy, 26, 600) }
  kv('ชื่อ-นามสกุล', person.full_name, L, y)
  kv('รหัสพนักงาน', person.employee_code, 700, y)
  y += 46
  kv('แผนก', person.department ?? '-', L, y)
  kv('วันที่จ่าย', thDate(period.pay_date), 700, y)
  y += 46
  kv('งวด', `${thDate(period.start_date)} – ${thDate(period.end_date)}`, L, y)
  y += 46
  const units = [s.work_days !== null ? `วันทำงาน ${s.work_days} วัน` : '', s.ot_hours !== null ? `OT ${s.ot_hours} ชั่วโมง` : ''].filter(Boolean).join(' · ')
  if (units) { kv('หน่วย', units, L, y); y += 46 }

  y += 24
  const mid = W / 2
  c.fillStyle = '#eef2f6'
  c.fillRect(L, y - 38, R - L, 56)
  text('รายได้', L + 16, y, 28, 600)
  text('จำนวนเงิน (บาท)', mid - 20, y, 24, 600, 'right')
  text('รายการหัก', mid + 20, y, 28, 600)
  text('จำนวนเงิน (บาท)', R - 16, y, 24, 600, 'right')
  y += 30
  const rowsY = y
  const rowH = 50
  INCOME.forEach((f, i) => {
    const yy = rowsY + 40 + i * rowH
    text(f.label, L + 16, yy, 26)
    text(baht(s[f.key as keyof Payslip] as number), mid - 20, yy, 26, 400, 'right')
  })
  DEDUCTIONS.forEach((f, i) => {
    const yy = rowsY + 40 + i * rowH
    const label = f.key === 'other_deduction' && s.other_deduction_note ? `${f.label} (${s.other_deduction_note})` : f.label
    text(label.length > 34 ? label.slice(0, 33) + '…' : label, mid + 20, yy, 26)
    text(baht(s[f.key as keyof Payslip] as number), R - 16, yy, 26, 400, 'right')
  })
  y = rowsY + 40 + Math.max(INCOME.length, DEDUCTIONS.length) * rowH
  line(L, y - 20, R, y - 20, 1, '#999')
  line(mid, rowsY - 68, mid, y + 40, 1, '#999')
  y += 22
  text('รวมรายได้', L + 16, y, 28, 600)
  text(baht(s.total_income), mid - 20, y, 28, 600, 'right')
  text('รวมรายการหัก', mid + 20, y, 28, 600)
  text(baht(s.total_deduction), R - 16, y, 28, 600, 'right')
  y += 40
  line(L, y, R, y, 3)

  y += 90
  c.fillStyle = '#e8f3ec'
  c.fillRect(L, y - 60, R - L, 90)
  text('รับสุทธิ', L + 24, y, 40, 600, 'left', '#0b5132')
  text(`${baht(s.net_pay)} บาท`, R - 24, y, 44, 600, 'right', '#0b5132')

  y += 90
  if (s.note) { text(`หมายเหตุ: ${s.note}`, L, y, 24, 400, 'left', '#333'); y += 40 }
  if (s.revision > 0) { text(`ฉบับแก้ไขครั้งที่ ${s.revision} (แทนฉบับก่อนหน้า)`, L, y, 24, 600, 'left', '#b54708'); y += 40 }

  const foot = H - 110
  line(L, foot - 40, R, foot - 40, 1, '#ccc')
  text('เอกสารนี้ออกจากระบบ QSPD Staff ตามยอดที่ฝ่ายเงินเดือนอนุมัติ หากข้อมูลไม่ถูกต้องโปรดแจ้งฝ่ายบุคคล/เงินเดือน', L, foot, 20, 400, 'left', '#666')
  text(`เวอร์ชันข้อมูล ${s.version_id.slice(0, 8)} · ${s.content_hash.slice(0, 12)}`, R, foot + 32, 20, 400, 'right', '#666')
  text(`ออกเอกสาร ${new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' }).format(new Date())}`, L, foot + 32, 20, 400, 'left', '#666')
}

export async function slipPdf(company: string, period: PayPeriod, person: SlipPerson, s: Payslip): Promise<Blob> {
  await slipFontsReady()
  const canvas = document.createElement('canvas')
  drawSlip(canvas, company, period, person, s)
  const jpeg = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('สร้างรูปสลิปไม่ได้'))), 'image/jpeg', 0.92))
  const bytes = jpegToPdf(new Uint8Array(await jpeg.arrayBuffer()), W, H, `${period.name} ${person.employee_code}`)
  return new Blob([bytes as BlobPart], { type: 'application/pdf' })
}

// Synchronous for the existing preview button; the fonts were requested when this module loaded with the app.
export function slipPreviewUrl(company: string, period: PayPeriod, person: SlipPerson, s: Payslip): string {
  const canvas = document.createElement('canvas')
  drawSlip(canvas, company, period, person, s)
  return canvas.toDataURL('image/png')
}
