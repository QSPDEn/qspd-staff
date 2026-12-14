// Calls to the kiosk RPCs, with errors sorted into "network" (nothing known to be saved) and "refused".
import { SELFIE_BUCKET, supabase } from '../supabase'
import { bangkokDate } from '../time'

export type ClockKind = 'in' | 'out'

export type IdentifyResult =
  | { result: 'matched'; attempt_id: string; kind: ClockKind; employee_code: string; full_name: string; nickname: string | null; expires_at: string }
  | { result: Exclude<MatchResult, 'matched'>; attempt_id: string }

export type MatchResult = 'matched' | 'no_match' | 'ambiguous' | 'no_face' | 'multi_face' | 'low_quality'
  | 'liveness_failed' | 'model_mismatch' | 'rate_limited' | 'no_templates'

export const RESULT_TEXT: Record<Exclude<MatchResult, 'matched'>, string> = {
  no_match: 'ยืนยันตัวตนไม่ได้ ไม่พบใบหน้าที่ลงทะเบียนไว้ที่ตรงพอ',
  ambiguous: 'ยืนยันตัวตนไม่ได้ ผลใกล้เคียงกันมากกว่าหนึ่งคน ระบบจึงไม่เลือกใคร',
  no_face: 'ไม่พบใบหน้า',
  multi_face: 'พบมากกว่าหนึ่งใบหน้า ให้ยืนหน้ากล้องคนเดียว',
  low_quality: 'ภาพไม่ชัดพอ ลองใหม่ในที่แสงสว่าง',
  liveness_failed: 'ตรวจการขยับศีรษะไม่ผ่าน ลองใหม่',
  model_mismatch: 'รุ่นโมเดลบนเครื่องไม่ตรงกับระบบ แจ้งผู้ดูแล',
  rate_limited: 'สแกนถี่เกินไป รอสักครู่',
  no_templates: 'ยังไม่มีใบหน้าที่ลงทะเบียนในระบบ',
}

export type Outcome<T> = { ok: true; data: T } | { ok: false; network: boolean; message: string }

/** supabase-js reports a dropped connection as a fetch TypeError ("Load failed" in Safari). */
export function isNetworkError(e: { message?: string; code?: string } | null | undefined): boolean {
  if (!e) return false
  if (e.code && /^[0-9A-Z]{5}$/.test(e.code)) return false // a Postgres error: the server answered
  return /fetch|network|load failed|timed? ?out|offline|connection/i.test(e.message ?? '')
}

/** Why the server refused to approve a fallback request (kiosk_manual_requests.check_failed). */
export const CHECK_FAILED_TEXT: Record<string, string> = {
  employee_inactive: 'พนักงานไม่อยู่ในสถานะใช้งาน',
  no_site: 'จุดลงเวลาของเครื่องถูกปิด',
  low_accuracy: 'พิกัดตอนขอไม่แม่นพอ',
  outside_area: 'ตอนขออยู่นอกพื้นที่ที่อนุญาต',
  wrong_site: 'ไม่ใช่จุดลงเวลาของพนักงานคนนี้',
}

/** Thai text for refusals the kiosk can hit; anything else is shown as the server wrote it. */
const SERVER_TEXT: [RegExp, string][] = [
  [/revoked or replaced after the scan/, 'ข้อมูลใบหน้าถูกถอนหรือเปลี่ยนหลังสแกน ยังไม่ได้บันทึกเวลา กรุณาสแกนใหม่หรือแจ้ง HR'],
  [/consent was revoked after the scan/, 'ความยินยอมใช้ใบหน้าถูกถอนหลังสแกน ยังไม่ได้บันทึกเวลา กรุณาใช้วิธีลงเวลาอื่น'],
  [/no active supervisor/, 'เครื่องนี้ยังไม่มีผู้ดูแล ใช้งานไม่ได้ กรุณาแจ้ง HR'],
  [/employee is no longer active/, 'พนักงานไม่อยู่ในสถานะใช้งาน ยังไม่ได้บันทึกเวลา'],
  [/match expired/, 'หมดเวลายืนยัน กรุณาสแกนใหม่'],
  [/already used; scan again|no valid match/, 'ผลสแกนนี้ใช้ไม่ได้แล้ว กรุณาสแกนใหม่'],
]
export function serverText(message: string): string {
  return SERVER_TEXT.find(([re]) => re.test(message))?.[1] ?? message
}

async function call<T>(fn: string, args: Record<string, unknown>): Promise<Outcome<T>> {
  try {
    const { data, error } = await supabase.rpc(fn, args)
    if (error) return { ok: false, network: isNetworkError(error), message: serverText(error.message) }
    return { ok: true, data: data as T }
  } catch (e) {
    return { ok: false, network: true, message: e instanceof Error ? e.message : String(e) }
  }
}

export type KioskInfo = {
  is_kiosk: boolean; kiosk_id?: string; name?: string; site_name?: string; supervisor_name?: string | null; enabled?: boolean
  model_id?: string; embedding_dims?: number; require_liveness?: boolean; liveness_method?: 'quick' | 'head_turn'; server_time: string
}

export const whoami = () => call<KioskInfo>('kiosk_whoami', {})

export function identify(args: {
  kind: ClockKind; modelId: string; faceCount: number; embedding: number[] | null
  quality: Record<string, unknown>; liveness: Record<string, unknown>
}) {
  return call<IdentifyResult>('kiosk_identify', {
    p_kind: args.kind, p_model_id: args.modelId, p_face_count: args.faceCount,
    p_embedding: args.embedding, p_quality: args.quality, p_liveness: args.liveness,
  })
}

export const cancelMatch = (attemptId: string, feedback: 'not_me' | 'timeout' | 'cancelled') =>
  call<null>('kiosk_cancel_match', { p_attempt_id: attemptId, p_feedback: feedback })

export async function uploadKioskPhoto(userId: string, blob: Blob): Promise<Outcome<string>> {
  const path = `${userId}/${bangkokDate()}/${crypto.randomUUID()}.jpg`
  try {
    const { error } = await supabase.storage.from(SELFIE_BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: false })
    if (error) return { ok: false, network: isNetworkError(error), message: error.message }
    return { ok: true, data: path }
  } catch (e) {
    return { ok: false, network: true, message: e instanceof Error ? e.message : String(e) }
  }
}

export type AttendanceRow = {
  id: string; status: 'accepted' | 'rejected'; reject_reason: string | null; recorded_at: string; kind: ClockKind
}

export function clock(args: {
  attemptId: string; kind: ClockKind; requestId: string; lat: number; lng: number; accuracy: number; photoPath: string
}) {
  return call<AttendanceRow>('kiosk_clock', {
    p_attempt_id: args.attemptId, p_kind: args.kind, p_request_id: args.requestId,
    p_latitude: args.lat, p_longitude: args.lng, p_accuracy_m: args.accuracy, p_photo_path: args.photoPath,
    p_device_time: new Date().toISOString(), p_user_agent: navigator.userAgent,
  })
}

export function manualRequest(args: {
  kind: ClockKind; code: string; requestId: string; lat: number; lng: number; accuracy: number; photoPath: string; attemptId?: string
}) {
  return call<{ request_id: string; requested_at: string; status: string }>('kiosk_manual_request', {
    p_kind: args.kind, p_employee_code: args.code, p_request_id: args.requestId,
    p_latitude: args.lat, p_longitude: args.lng, p_accuracy_m: args.accuracy, p_photo_path: args.photoPath,
    p_attempt_id: args.attemptId ?? null,
  })
}

export const REJECT_TEXT: Record<string, string> = {
  duplicate: 'ลงเวลาไปแล้วภายใน 2 นาทีที่ผ่านมา ไม่บันทึกซ้ำ',
  outside_area: 'เครื่องอยู่นอกรัศมีจุดลงเวลา แจ้งผู้ดูแล',
  low_accuracy: 'พิกัดของเครื่องไม่แม่นพอ แจ้งผู้ดูแล',
  no_site: 'จุดลงเวลาของเครื่องนี้ถูกปิด แจ้งผู้ดูแล',
  wrong_site: 'พนักงานคนนี้ไม่ได้กำหนดให้ลงเวลาที่จุดนี้',
}
