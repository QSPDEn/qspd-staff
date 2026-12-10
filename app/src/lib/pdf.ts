/** Builds a one-page A4 PDF that shows a single JPEG full-page (DCTDecode). No dependencies. */
export function jpegToPdf(jpeg: Uint8Array, width: number, height: number, title = ''): Uint8Array {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const offsets: number[] = []
  let length = 0
  const push = (p: Uint8Array | string) => {
    const b = typeof p === 'string' ? enc.encode(p) : p
    parts.push(b)
    length += b.length
  }
  const obj = (n: number, body: string | (() => void)) => {
    offsets[n] = length
    push(`${n} 0 obj\n`)
    if (typeof body === 'string') push(body)
    else body()
    push('\nendobj\n')
  }
  const W = 595.28
  const H = 841.89
  // PDF text strings in UTF-16BE so a Thai title survives.
  const utf16 = (s: string) => {
    let hex = 'FEFF'
    for (const ch of s) {
      const cp = ch.codePointAt(0)!
      if (cp > 0xffff) {
        const v = cp - 0x10000
        hex += (0xd800 + (v >> 10)).toString(16).padStart(4, '0') + (0xdc00 + (v & 0x3ff)).toString(16).padStart(4, '0')
      } else hex += cp.toString(16).padStart(4, '0')
    }
    return `<${hex.toUpperCase()}>`
  }
  const content = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`

  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>')
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`)
  obj(4, () => {
    push(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`)
    push(jpeg)
    push('\nendstream')
  })
  obj(5, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`)
  obj(6, `<< /Title ${utf16(title)} /Producer (QSPD Staff) >>`)
  const xref = length
  push(`xref\n0 7\n0000000000 65535 f \n`)
  for (let n = 1; n <= 6; n++) push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`)
  push(`trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`)

  const out = new Uint8Array(length)
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
