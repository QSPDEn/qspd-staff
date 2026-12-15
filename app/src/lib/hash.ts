// SHA-256 of file bytes as lowercase hex (Web Crypto). Same helper as lib/payslip.ts on main.
export async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', buf)
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
