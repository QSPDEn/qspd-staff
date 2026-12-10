import { useEffect, useRef, useState } from 'react'
import { captureFrame } from '../lib/selfie'

type Props = { onConfirm: (photo: Blob) => void; onCancel: () => void; busy?: boolean }

/** Live front camera only: no gallery upload, so the photo is taken at the time of clocking. */
export function SelfieCamera({ onConfirm, onCancel, busy }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [photo, setPhoto] = useState<Blob | null>(null)
  const [preview, setPreview] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('เบราว์เซอร์นี้เปิดกล้องไม่ได้ ถ้าเปิดจาก LINE ให้กด “เปิดในเบราว์เซอร์” (Chrome หรือ Safari) หรือติดตั้งแอปลงหน้าจอ')
        return
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 720 }, height: { ideal: 960 } },
          audio: false,
        })
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        streamRef.current = stream
        if (videoRef.current) {
          videoRef.current.srcObject = stream
          await videoRef.current.play().catch(() => undefined)
        }
      } catch (e) {
        const name = e instanceof DOMException ? e.name : ''
        setError(
          name === 'NotAllowedError'
            ? 'ไม่ได้รับอนุญาตให้ใช้กล้อง กรุณาอนุญาต Camera ให้เว็บนี้ในการตั้งค่าเบราว์เซอร์'
            : 'เปิดกล้องไม่ได้ กรุณาปิดแอปอื่นที่ใช้กล้องอยู่แล้วลองใหม่',
        )
      }
    }
    start()
    return () => {
      cancelled = true
      streamRef.current?.getTracks().forEach((t) => t.stop())
    }
  }, [])

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview) }, [preview])

  async function take() {
    if (!videoRef.current) return
    try {
      const blob = await captureFrame(videoRef.current)
      setPhoto(blob)
      setPreview(URL.createObjectURL(blob))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  if (error) {
    return (
      <div className="card">
        <p className="error">{error}</p>
        <button className="secondary" onClick={onCancel}>ย้อนกลับ</button>
      </div>
    )
  }

  return (
    <div className="camera">
      <div className="camera-frame">
        <video ref={videoRef} playsInline muted autoPlay className={photo ? 'hidden' : 'mirror'} />
        {preview && <img src={preview} alt="รูปเซลฟีที่ถ่าย" />}
      </div>
      {!photo ? (
        <div className="row">
          <button className="secondary" onClick={onCancel}>ยกเลิก</button>
          <button className="primary" onClick={take}>ถ่ายรูป</button>
        </div>
      ) : (
        <div className="row">
          <button className="secondary" disabled={busy} onClick={() => { setPhoto(null); setPreview(null) }}>ถ่ายใหม่</button>
          <button className="primary" disabled={busy} onClick={() => onConfirm(photo)}>{busy ? 'กำลังบันทึก…' : 'ยืนยันลงเวลา'}</button>
        </div>
      )}
    </div>
  )
}
