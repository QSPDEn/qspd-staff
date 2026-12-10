export type ClockKind = 'in' | 'out'
export type Role = 'employee' | 'supervisor' | 'hr' | 'admin'

export const KIND_LABEL: Record<ClockKind, string> = { in: 'เข้างาน', out: 'ออกงาน' }

export const ROLE_LABEL: Record<Role, string> = {
  employee: 'พนักงาน',
  supervisor: 'หัวหน้างาน',
  hr: 'HR',
  admin: 'ผู้ดูแลระบบ',
}

export const REJECT_LABEL: Record<string, string> = {
  no_site: 'ยังไม่มีสถานที่ทำงานที่ลงเวลาได้ (ให้ HR ตั้งค่าสถานที่)',
  low_accuracy: 'ตำแหน่งจากโทรศัพท์ไม่แม่นยำพอ',
  outside_area: 'อยู่นอกพื้นที่บริษัท',
  duplicate: 'กดซ้ำภายใน 2 นาที',
}

export function rejectLabel(reason: string | null | undefined): string {
  if (!reason) return ''
  return REJECT_LABEL[reason] ?? reason
}

/** Turns database error text into Thai for the user. */
export function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : typeof err === 'object' && err && 'message' in err ? String((err as { message: unknown }).message) : String(err)
  if (/Invalid login credentials/i.test(msg)) return 'รหัสพนักงาน/อีเมล หรือรหัสผ่านไม่ถูกต้อง'
  if (/selfie not found/i.test(msg)) return 'ไม่พบรูปเซลฟีที่เพิ่งถ่าย กรุณาถ่ายใหม่'
  if (/already used/i.test(msg)) return 'รูปนี้ถูกใช้ลงเวลาไปแล้ว กรุณาถ่ายใหม่'
  if (/no active employee/i.test(msg)) return 'บัญชีนี้ไม่มีสิทธิ์ลงเวลา กรุณาติดต่อ HR'
  if (/only an admin/i.test(msg)) return 'เฉพาะผู้ดูแลระบบเท่านั้นที่กำหนดสิทธิ์ HR/ผู้ดูแลระบบได้'
  if (/login account links/i.test(msg)) return 'เฉพาะผู้ดูแลระบบเท่านั้นที่เปลี่ยนบัญชีล็อกอินที่ผูกไว้ได้'
  if (/duplicate key.*employee_code/i.test(msg)) return 'รหัสพนักงานนี้มีอยู่แล้ว'
  if (/duplicate key.*email/i.test(msg)) return 'อีเมลนี้ถูกใช้กับพนักงานคนอื่นแล้ว'
  if (/reason is required/i.test(msg)) return 'กรุณาระบุเหตุผลอย่างน้อย 3 ตัวอักษร'
  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return 'เชื่อมต่ออินเทอร์เน็ตไม่ได้ กรุณาลองใหม่'
  return msg
}
