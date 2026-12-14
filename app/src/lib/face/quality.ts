// Pure checks for one camera frame and the head-turn challenge. No camera or model here, so they are unit-tested.
//
// IMPORTANT: the head-turn challenge only makes a still printed photo harder to use. It does NOT stop a video
// replay or someone moving a phone screen, and must never be described as reliable anti-spoofing.

export type FaceObs = {
  /** Box in video pixels. */
  box: [number, number, number, number]
  score: number
  /** Radians; sign depends on the camera, see YAW_SIGN. */
  yaw: number
  pitch: number
  /** Mean luminance of the face box, 0..1. */
  brightness: number
  /** Model scores 0..1 (Human antispoof "real" and liveness "live"); weak hints only. */
  real?: number
  live?: number
  embedding?: number[]
}

export type FrameObs = { width: number; height: number; faces: FaceObs[] }

export const LIMITS = {
  minScore: 0.7,
  /** Face box height as a share of the shorter frame side. */
  minFaceShare: 0.28,
  maxFaceShare: 0.9,
  minBrightness: 0.22,
  maxBrightness: 0.88,
  /** Looking straight: |yaw| and |pitch| below this (radians, about 14 degrees). */
  frontMaxAngle: 0.25,
  /** Head turn counts when |yaw| goes past this (about 20 degrees). */
  turnMinAngle: 0.35,
  /** Faces must not touch the frame edge (share of width/height). */
  edgeMargin: 0.02,
}

export type QualityIssue =
  | 'no_face' | 'multi_face' | 'low_score' | 'too_small' | 'too_close' | 'too_dark' | 'too_bright'
  | 'not_front' | 'off_edge'

export type Quality = {
  passed: boolean
  issues: QualityIssue[]
  faceCount: number
  metrics?: { score: number; share: number; brightness: number; yaw: number; pitch: number }
}

/** Checks one frame. `requireFront` = false while the person is asked to turn their head. */
export function checkFrame(f: FrameObs, requireFront = true): Quality {
  const faceCount = f.faces.length
  if (faceCount === 0) return { passed: false, issues: ['no_face'], faceCount }
  if (faceCount > 1) return { passed: false, issues: ['multi_face'], faceCount }
  const face = f.faces[0]
  const [x, y, w, h] = face.box
  const share = h / Math.min(f.width, f.height)
  const issues: QualityIssue[] = []
  if (face.score < LIMITS.minScore) issues.push('low_score')
  if (share < LIMITS.minFaceShare) issues.push('too_small')
  if (share > LIMITS.maxFaceShare) issues.push('too_close')
  if (face.brightness < LIMITS.minBrightness) issues.push('too_dark')
  if (face.brightness > LIMITS.maxBrightness) issues.push('too_bright')
  if (requireFront && (Math.abs(face.yaw) > LIMITS.frontMaxAngle || Math.abs(face.pitch) > LIMITS.frontMaxAngle)) {
    issues.push('not_front')
  }
  const mx = f.width * LIMITS.edgeMargin
  const my = f.height * LIMITS.edgeMargin
  if (x < mx || y < my || x + w > f.width - mx || y + h > f.height - my) issues.push('off_edge')
  return {
    passed: issues.length === 0,
    issues,
    faceCount,
    metrics: { score: face.score, share, brightness: face.brightness, yaw: face.yaw, pitch: face.pitch },
  }
}

export const ISSUE_TEXT: Record<QualityIssue, string> = {
  no_face: 'ไม่พบใบหน้า ยืนตรงหน้ากล้อง',
  multi_face: 'พบมากกว่าหนึ่งใบหน้า ให้ยืนหน้ากล้องคนเดียว',
  low_score: 'เห็นใบหน้าไม่ชัด ถอดหน้ากาก/หมวก แล้วมองกล้อง',
  too_small: 'เข้ามาใกล้กล้องอีกนิด',
  too_close: 'ถอยห่างจากกล้องอีกนิด',
  too_dark: 'แสงน้อยเกินไป เปิดไฟหรือหันเข้าหาแสง',
  too_bright: 'แสงจ้าเกินไป หลีกเลี่ยงแสงย้อน',
  not_front: 'มองตรงเข้ากล้อง',
  off_edge: 'ให้ใบหน้าอยู่กลางกรอบ',
}

// ---------------------------------------------------------------------------
// Head-turn challenge (weak, see top of file)
// ---------------------------------------------------------------------------

/** +1 if turning to the person's own LEFT gives positive yaw in the mirrored front camera. Verify on device. */
export const YAW_SIGN = 1

export type ChallengeDir = 'left' | 'right'
export type ChallengeState = {
  dir: ChallengeDir
  startedAt: number
  phase: 'front1' | 'turn' | 'front2' | 'passed' | 'timeout'
  sawTurnAt?: number
}

export const CHALLENGE_TIMEOUT_MS = 7000

export function newChallenge(now: number, random: () => number = Math.random): ChallengeState {
  return { dir: random() < 0.5 ? 'left' : 'right', startedAt: now, phase: 'front1' }
}

/** Steps the challenge with the yaw of the single face in the current frame. */
export function stepChallenge(s: ChallengeState, yaw: number, now: number): ChallengeState {
  if (s.phase === 'passed' || s.phase === 'timeout') return s
  if (now - s.startedAt > CHALLENGE_TIMEOUT_MS) return { ...s, phase: 'timeout' }
  const signed = yaw * YAW_SIGN * (s.dir === 'left' ? 1 : -1)
  const front = Math.abs(yaw) <= LIMITS.frontMaxAngle
  switch (s.phase) {
    case 'front1':
      return front ? { ...s, phase: 'turn' } : s
    case 'turn':
      return signed >= LIMITS.turnMinAngle ? { ...s, phase: 'front2', sawTurnAt: now } : s
    case 'front2':
      return front ? { ...s, phase: 'passed' } : s
  }
}

export const CHALLENGE_TEXT: Record<ChallengeDir, string> = {
  left: 'หันหน้าไปทางซ้ายของคุณช้า ๆ แล้วกลับมามองตรง',
  right: 'หันหน้าไปทางขวาของคุณช้า ๆ แล้วกลับมามองตรง',
}

// ---------------------------------------------------------------------------
// "Quick" scan: one face, looking straight, held still for a moment. No head turn.
// This only filters blurred / passing faces. It gives LESS protection against a photo or video than the
// head-turn prompt (which is itself not reliable anti-spoofing), so a kiosk using it must be supervised.
// ---------------------------------------------------------------------------
export const STEADY = {
  /** Consecutive good frames needed (about 0.9 s at 300 ms per frame). */
  frames: 3,
  /** Face centre may move at most this share of the frame width between frames. */
  maxMove: 0.04,
  /** Face size may change at most this share between frames. */
  maxScale: 0.08,
}

export type SteadyState = { count: number; cx: number; cy: number; h: number }

/** Feed every frame that passed checkFrame(…, true). Returns the new state; `count >= STEADY.frames` = ready. */
export function stepSteady(prev: SteadyState | null, face: Pick<FaceObs, 'box'>, frameWidth: number): SteadyState {
  const [x, y, w, h] = face.box
  const next = { count: 1, cx: x + w / 2, cy: y + h / 2, h }
  if (!prev) return next
  const move = Math.hypot(next.cx - prev.cx, next.cy - prev.cy) / frameWidth
  const scale = Math.abs(h - prev.h) / prev.h
  return move <= STEADY.maxMove && scale <= STEADY.maxScale ? { ...next, count: prev.count + 1 } : next
}
