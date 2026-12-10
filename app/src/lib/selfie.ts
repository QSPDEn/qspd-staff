import { SELFIE_BUCKET, supabase } from './supabase'
import { bangkokDate } from './time'

export const MAX_SELFIE_BYTES = 120 * 1024 // also enforced by the storage bucket (file_size_limit)

/** [longest side in px, JPEG quality] tried in order until the photo fits the limit. */
export const ATTEMPTS: ReadonlyArray<readonly [number, number]> = [
  [720, 0.8], [720, 0.7], [720, 0.6], [600, 0.6], [480, 0.6], [480, 0.5], [360, 0.5], [360, 0.4],
]

export const TOO_BIG_MESSAGE = 'บีบรูปให้ไม่เกิน 120 KB ไม่ได้ กรุณาถ่ายใหม่ (ลองในที่แสงสว่างพอ หน้าตรง พื้นหลังเรียบ)'

/** Re-encodes with smaller size/quality until the result is at most `limit` bytes. */
export async function compressToLimit(
  encode: (maxSide: number, quality: number) => Promise<Blob>,
  limit = MAX_SELFIE_BYTES,
): Promise<Blob> {
  for (const [side, quality] of ATTEMPTS) {
    const blob = await encode(side, quality)
    if (blob.size > 0 && blob.size <= limit) return blob
  }
  throw new Error(TOO_BIG_MESSAGE)
}

/** Takes the current video frame (mirrored like the preview) as a JPEG of at most 120 KB. */
export function captureFrame(video: HTMLVideoElement): Promise<Blob> {
  const w = video.videoWidth
  const h = video.videoHeight
  if (!w || !h) return Promise.reject(new Error('กล้องยังไม่พร้อม'))
  const encode = (maxSide: number, quality: number) => {
    const scale = Math.min(1, maxSide / Math.max(w, h))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(w * scale)
    canvas.height = Math.round(h * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) return Promise.reject(new Error('สร้างรูปไม่ได้'))
    ctx.translate(canvas.width, 0)
    ctx.scale(-1, 1)
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    return new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('สร้างรูปไม่ได้'))), 'image/jpeg', quality),
    )
  }
  return compressToLimit(encode)
}

/** Uploads to <auth uid>/<bangkok date>/<random>.jpg; storage policy only allows the user's own folder. */
export async function uploadSelfie(userId: string, blob: Blob): Promise<string> {
  if (blob.size > MAX_SELFIE_BYTES) throw new Error(TOO_BIG_MESSAGE)
  const path = `${userId}/${bangkokDate()}/${crypto.randomUUID()}.jpg`
  const { error } = await supabase.storage.from(SELFIE_BUCKET).upload(path, blob, {
    contentType: 'image/jpeg',
    upsert: false,
  })
  if (error) throw error
  return path
}

export async function signedUrls(paths: string[]): Promise<Record<string, string>> {
  if (paths.length === 0) return {}
  const { data, error } = await supabase.storage.from(SELFIE_BUCKET).createSignedUrls(paths, 600)
  if (error) throw error
  const out: Record<string, string> = {}
  for (const d of data) if (d.path && d.signedUrl) out[d.path] = d.signedUrl
  return out
}
