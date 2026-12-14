// On-device face engine: Human 3.3.6 (TensorFlow.js, WebGL backend). Loaded only on kiosk / enrolment / test pages.
// Detection, recognition (embedding) and the anti-spoof hints are separate outputs; the server makes the decision.
import type { FaceObs, FrameObs } from './quality'

export const MODEL_ID = 'human-3.3.6-faceres'
export const EMBEDDING_DIMS = 1024

type HumanModule = typeof import('@vladmandic/human')
type HumanInstance = InstanceType<HumanModule['Human']>

let human: HumanInstance | null = null
let loading: Promise<HumanInstance> | null = null

export type LoadInfo = { backend: string; ms: number; webgl: string | null }

export async function loadEngine(onInfo?: (i: LoadInfo) => void): Promise<HumanInstance> {
  if (human) return human
  if (!loading) {
    loading = (async () => {
      const t0 = performance.now()
      const { Human } = await import('@vladmandic/human')
      const h = new Human({
        modelBasePath: '/face-models/',
        backend: 'webgl',
        async: true,
        warmup: 'none',
        cacheSensitivity: 0,          // never reuse an old result for a new frame
        filter: { enabled: false },
        gesture: { enabled: false },
        body: { enabled: false },
        hand: { enabled: false },
        object: { enabled: false },
        segmentation: { enabled: false },
        face: {
          enabled: true,
          detector: { enabled: true, rotation: false, maxDetected: 3, minConfidence: 0.5, return: false },
          mesh: { enabled: true },
          attention: { enabled: false },
          iris: { enabled: false },
          emotion: { enabled: false },
          gear: { enabled: false },
          description: { enabled: true, minConfidence: 0.1 },
          antispoof: { enabled: true },
          liveness: { enabled: true },
        },
      })
      await h.load()
      const gl = h.tf?.getBackend?.() ?? h.config.backend
      onInfo?.({ backend: String(gl), ms: Math.round(performance.now() - t0), webgl: webglRenderer() })
      human = h
      return h
    })()
  }
  return loading
}

function webglRenderer(): string | null {
  try {
    const c = document.createElement('canvas')
    const gl = (c.getContext('webgl2') ?? c.getContext('webgl')) as WebGLRenderingContext | null
    if (!gl) return null
    return `${gl instanceof WebGLRenderingContext ? 'webgl1' : 'webgl2'} ${gl.getParameter(gl.RENDERER)}`
  } catch {
    return null
  }
}

const lumCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null

/** Mean luminance (0..1) of a box of the video, sampled at 32x32. */
function brightness(video: HTMLVideoElement, box: [number, number, number, number]): number {
  if (!lumCanvas) return 0.5
  lumCanvas.width = 32
  lumCanvas.height = 32
  const ctx = lumCanvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return 0.5
  const [x, y, w, h] = box
  ctx.drawImage(video, Math.max(0, x), Math.max(0, y), Math.max(1, w), Math.max(1, h), 0, 0, 32, 32)
  const d = ctx.getImageData(0, 0, 32, 32).data
  let sum = 0
  for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]
  return sum / (d.length / 4) / 255
}

export type DetectTiming = { ms: number }

/** Runs detection + recognition on the current video frame. */
export async function detectFrame(video: HTMLVideoElement): Promise<FrameObs & DetectTiming> {
  const h = await loadEngine()
  const t0 = performance.now()
  const res = await h.detect(video)
  const ms = Math.round(performance.now() - t0)
  const faces: FaceObs[] = (res.face ?? []).map((f) => ({
    box: [f.box[0], f.box[1], f.box[2], f.box[3]],
    score: f.score,
    yaw: f.rotation?.angle?.yaw ?? 0,
    pitch: f.rotation?.angle?.pitch ?? 0,
    brightness: brightness(video, [f.box[0], f.box[1], f.box[2], f.box[3]]),
    real: f.real,
    live: f.live,
    embedding: f.embedding && f.embedding.length === EMBEDDING_DIMS ? Array.from(f.embedding) : undefined,
  }))
  return { width: video.videoWidth, height: video.videoHeight, faces, ms }
}

/** Rough JS heap use where the browser reports it (not in Safari). */
export function memoryMb(): number | null {
  const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
  return m ? Math.round(m.usedJSHeapSize / 1048576) : null
}
