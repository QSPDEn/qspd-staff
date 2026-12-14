import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'

export type FaceCameraHandle = { video: HTMLVideoElement | null }

/** Front camera for kiosk / enrolment. Live camera only; never a gallery upload. */
/** Large instruction drawn ON the video, where the eyes are while holding the pose (top when looking up, …). */
export type CamOverlay = { text: string; at: 'top' | 'bottom' }

export const FaceCamera = forwardRef<FaceCameraHandle, { ring?: 'idle' | 'ok' | 'bad'; overlay?: CamOverlay | null; onError?: (m: string) => void }>(
  function FaceCamera({ ring = 'idle', overlay, onError }, ref) {
    const videoRef = useRef<HTMLVideoElement>(null)
    const [error, setError] = useState<string | null>(null)
    useImperativeHandle(ref, () => ({ get video() { return videoRef.current } }), [])

    useEffect(() => {
      let stream: MediaStream | null = null
      let cancelled = false
      async function start() {
        if (!navigator.mediaDevices?.getUserMedia) {
          const m = 'เบราว์เซอร์นี้เปิดกล้องไม่ได้ ต้องเปิดผ่าน HTTPS (หรือ localhost) ใน Safari, Chrome หรือ Edge'
          setError(m); onError?.(m)
          return
        }
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false,
          })
          if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return }
          if (videoRef.current) {
            videoRef.current.srcObject = stream
            await videoRef.current.play().catch(() => undefined)
          }
        } catch (e) {
          const name = e instanceof DOMException ? e.name : ''
          const m = name === 'NotAllowedError' || name === 'SecurityError'
            ? 'ไม่ได้รับอนุญาตให้ใช้กล้อง: กดไอคอนกล้อง/แม่กุญแจที่แถบที่อยู่ เลือก "อนุญาต" แล้วโหลดหน้าใหม่'
            : name === 'NotFoundError' || name === 'OverconstrainedError'
              ? 'ไม่พบกล้องในเครื่องนี้'
              : 'เปิดกล้องไม่ได้ กรุณาปิดโปรแกรมอื่นที่ใช้กล้องอยู่ (เช่น Zoom/Teams) แล้วโหลดหน้าใหม่'
          setError(m); onError?.(m)
        }
      }
      start()
      return () => { cancelled = true; stream?.getTracks().forEach((t) => t.stop()) }
    }, [onError])

    if (error) return <p className="error">{error}</p>
    return (
      <div className={`face-cam ring-${ring}`}>
        <video ref={videoRef} playsInline muted autoPlay className="mirror" />
        <div className="face-oval" />
        {overlay && <div className={`cam-overlay at-${overlay.at}`} aria-live="polite">{overlay.text}</div>}
      </div>
    )
  },
)

/** JPEG evidence photo of the current frame (mirrored like the preview), at most ~120 KB. */
export async function snapshot(video: HTMLVideoElement): Promise<Blob> {
  const { captureFrame } = await import('../lib/selfie')
  return captureFrame(video)
}

