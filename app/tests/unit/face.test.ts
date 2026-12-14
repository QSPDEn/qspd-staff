import { describe, expect, it } from 'vitest'
import { CHECK_FAILED_TEXT, isNetworkError, RESULT_TEXT, serverText } from '../../src/lib/face/kioskApi'
import { inPose, POSE_TEXT, poseHint } from '../../src/lib/face/poses'
import {
  CHALLENGE_TIMEOUT_MS, checkFrame, LIMITS, newChallenge, STEADY, stepChallenge, stepSteady, YAW_SIGN, type FaceObs, type FrameObs,
} from '../../src/lib/face/quality'
import { cosine, syntheticFace } from '../../src/lib/face/synthetic'

const face = (o: Partial<FaceObs> = {}): FaceObs => ({
  box: [200, 120, 240, 240], score: 0.95, yaw: 0, pitch: 0, brightness: 0.5, ...o,
})
const frame = (faces: FaceObs[]): FrameObs => ({ width: 640, height: 480, faces })

describe('checkFrame: one clear, front-facing face only', () => {
  it('passes a good frame', () => {
    expect(checkFrame(frame([face()]))).toMatchObject({ passed: true, issues: [], faceCount: 1 })
  })
  it('refuses no face and more than one face', () => {
    expect(checkFrame(frame([])).issues).toEqual(['no_face'])
    expect(checkFrame(frame([face(), face({ box: [10, 10, 200, 200] })])).issues).toEqual(['multi_face'])
  })
  it('refuses small, close, dark, bright, turned, blurred and cut-off faces', () => {
    expect(checkFrame(frame([face({ box: [300, 200, 80, 80] })])).issues).toContain('too_small')
    expect(checkFrame(frame([face({ box: [100, 10, 460, 460] })])).issues).toContain('too_close')
    expect(checkFrame(frame([face({ brightness: 0.1 })])).issues).toContain('too_dark')
    expect(checkFrame(frame([face({ brightness: 0.95 })])).issues).toContain('too_bright')
    expect(checkFrame(frame([face({ yaw: 0.5 })])).issues).toContain('not_front')
    expect(checkFrame(frame([face({ score: 0.4 })])).issues).toContain('low_score')
    expect(checkFrame(frame([face({ box: [0, 120, 240, 240] })])).issues).toContain('off_edge')
  })
  it('allows a turned head while the challenge asks for it', () => {
    expect(checkFrame(frame([face({ yaw: 0.5 })]), false).passed).toBe(true)
  })
})

describe('head-turn challenge (weak check, not anti-spoofing)', () => {
  const left = LIMITS.turnMinAngle * YAW_SIGN + 0.05 * YAW_SIGN
  it('passes front -> turn the asked way -> front', () => {
    let s = newChallenge(0, () => 0.1) // left
    expect(s.dir).toBe('left')
    s = stepChallenge(s, 0, 100)
    expect(s.phase).toBe('turn')
    s = stepChallenge(s, -left, 200) // wrong way does nothing
    expect(s.phase).toBe('turn')
    s = stepChallenge(s, left, 300)
    expect(s.phase).toBe('front2')
    s = stepChallenge(s, 0.02, 400)
    expect(s.phase).toBe('passed')
  })
  it('a still photo never passes and times out', () => {
    let s = newChallenge(0, () => 0.9) // right
    for (let t = 0; t <= CHALLENGE_TIMEOUT_MS + 400; t += 300) s = stepChallenge(s, 0, t)
    expect(s.phase).toBe('timeout')
  })
})

describe('enrolment poses', () => {
  it('recognises each pose and rejects extreme angles', () => {
    expect(inPose({ yaw: 0, pitch: 0 }, 'front')).toBe(true)
    expect(inPose({ yaw: 0.2 * YAW_SIGN, pitch: 0 }, 'left')).toBe(true)
    expect(inPose({ yaw: -0.2 * YAW_SIGN, pitch: 0 }, 'right')).toBe(true)
    expect(inPose({ yaw: 0, pitch: 0.2 }, 'up')).toBe(true)
    expect(inPose({ yaw: 0, pitch: -0.2 }, 'down')).toBe(true)
    expect(inPose({ yaw: 0.8 * YAW_SIGN, pitch: 0 }, 'left')).toBe(false)
    expect(inPose({ yaw: 0.2 * YAW_SIGN, pitch: 0 }, 'front')).toBe(false)
  })
})

describe('network vs refused errors', () => {
  it('treats fetch failures as network, Postgres errors as answers', () => {
    expect(isNetworkError({ message: 'TypeError: Load failed' })).toBe(true)
    expect(isNetworkError({ message: 'Failed to fetch' })).toBe(true)
    expect(isNetworkError({ message: 'match expired; scan again', code: '22023' })).toBe(false)
    expect(isNetworkError({ message: 'connection refused', code: '42501' })).toBe(false)
    expect(isNetworkError(null)).toBe(false)
  })
  it('has Thai text for every refusal', () => {
    for (const k of ['no_match', 'ambiguous', 'multi_face', 'liveness_failed'] as const) expect(RESULT_TEXT[k]).toMatch(/[ก-๙]/)
  })
})

describe('synthetic faces used by tests', () => {
  it('samples stay close to their person, strangers are far, lookalikes in between', () => {
    const a = syntheticFace(1)
    const b = syntheticFace(2)
    const l = syntheticFace(3, { like: a, similarity: 0.8 })
    expect(cosine(a.sample(0.35, 1), a.base)).toBeGreaterThan(0.9)
    expect(Math.abs(cosine(a.base, b.base))).toBeLessThan(0.15)
    expect(cosine(a.base, l.base)).toBeCloseTo(0.8, 1)
    const mid = a.mix(l)
    expect(Math.abs(cosine(mid, a.base) - cosine(mid, l.base))).toBeLessThan(0.02)
  })
})

describe('kiosk refusal text', () => {
  it('explains a match voided by a revoke or consent withdrawal in Thai, and keeps unknown messages', () => {
    expect(serverText('face enrolment was revoked or replaced after the scan; scan again')).toMatch(/ถูกถอนหรือเปลี่ยนหลังสแกน/)
    expect(serverText('face consent was revoked after the scan; scan again')).toMatch(/ความยินยอม/)
    expect(serverText('something else')).toBe('something else')
  })
})

describe('fallback approval refusal text', () => {
  it('has Thai text for every server check and for a kiosk without a supervisor', () => {
    for (const k of ['employee_inactive', 'no_site', 'low_accuracy', 'outside_area', 'wrong_site']) expect(CHECK_FAILED_TEXT[k]).toBeTruthy()
    expect(serverText('kiosk has no active supervisor; ask HR')).toMatch(/ผู้ดูแล/)
  })
})

describe('enrolment pose hint', () => {
  it('never repeats the pose instruction and says when the turn is too far', () => {
    for (const pose of ['front', 'left', 'right', 'up', 'down'] as const) {
      expect(poseHint({ yaw: 0, pitch: 0 }, pose)).not.toContain(POSE_TEXT[pose])
    }
    expect(poseHint({ yaw: 0, pitch: 0.7 }, 'up')).toMatch(/มากเกินไป/)
    expect(poseHint({ yaw: 0, pitch: 0.05 }, 'up')).toMatch(/อีกนิด/)
    expect(poseHint({ yaw: 0, pitch: 0.7 }, 'up')).toMatch(/ก้ม\/เงย 40°/)
  })
})

describe('quick scan (hold still, no head turn)', () => {
  const at = (x: number, h = 240) => ({ box: [x, 120, 240, h] as [number, number, number, number] })
  it('needs a few consecutive still frames', () => {
    let s = stepSteady(null, at(200), 640)
    for (let i = 1; i < STEADY.frames; i++) s = stepSteady(s, at(200 + i * 3), 640)
    expect(s.count).toBe(STEADY.frames)
  })
  it('starts again when the face moves or changes size', () => {
    let s = stepSteady(null, at(200), 640)
    s = stepSteady(s, at(200), 640)
    expect(stepSteady(s, at(300), 640).count).toBe(1)
    expect(stepSteady(s, at(200, 300), 640).count).toBe(1)
  })
})
