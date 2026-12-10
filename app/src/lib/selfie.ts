import { SELFIE_BUCKET, supabase } from './supabase'
import { bangkokDate } from './time'

const MAX_SIDE = 720

/** Draws the current video frame (mirrored like the preview) to a JPEG under ~150 KB. */
export function captureFrame(video: HTMLVideoElement): Promise<Blob> {
  const w = video.videoWidth
  const h = video.videoHeight
  if (!w || !h) return Promise.reject(new Error('กล้องยังไม่พร้อม'))
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale)
  canvas.height = Math.round(h * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) return Promise.reject(new Error('สร้างรูปไม่ได้'))
  ctx.translate(canvas.width, 0)
  ctx.scale(-1, 1)
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('สร้างรูปไม่ได้'))), 'image/jpeg', 0.8),
  )
}

/** Uploads to <auth uid>/<bangkok date>/<random>.jpg; storage policy only allows the user's own folder. */
export async function uploadSelfie(userId: string, blob: Blob): Promise<string> {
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
