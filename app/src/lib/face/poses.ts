// Enrolment poses: several angles of the same person. Pure, unit-tested.
import { LIMITS, YAW_SIGN, type FaceObs } from './quality'

export type Pose = 'front' | 'left' | 'right' | 'up' | 'down'
export const ENROLL_POSES: Pose[] = ['front', 'left', 'right', 'up', 'down']

/** Arrow shown with the instruction on the camera image (the preview is mirrored, so left/right match the person). */
export const POSE_ARROW: Record<Pose, string> = { front: '●', left: '⬅', right: '➡', up: '⬆', down: '⬇' }
/** Where to draw the instruction so it can be read while holding the pose. */
export const POSE_TEXT_AT: Record<Pose, 'top' | 'bottom'> = { front: 'top', left: 'top', right: 'top', up: 'top', down: 'bottom' }

export const POSE_TEXT: Record<Pose, string> = {
  front: 'มองตรงเข้ากล้อง',
  left: 'หันซ้ายเล็กน้อย',
  right: 'หันขวาเล็กน้อย',
  up: 'เงยหน้าเล็กน้อย',
  down: 'ก้มหน้าเล็กน้อย',
}

const SMALL = 0.12  // must turn at least this much (about 7 degrees)
const LARGE = 0.45  // but not more than this (about 26 degrees): the face must stay recognisable

/** True when the face is held in the requested pose. Pitch sign: positive = looking up (Human). */
export function inPose(face: Pick<FaceObs, 'yaw' | 'pitch'>, pose: Pose): boolean {
  const yaw = face.yaw * YAW_SIGN
  const { pitch } = face
  const flatPitch = Math.abs(pitch) <= LIMITS.frontMaxAngle
  const flatYaw = Math.abs(yaw) <= LIMITS.frontMaxAngle
  switch (pose) {
    case 'front': return Math.abs(yaw) < SMALL && Math.abs(pitch) < SMALL
    case 'left': return yaw >= SMALL && yaw <= LARGE && flatPitch
    case 'right': return -yaw >= SMALL && -yaw <= LARGE && flatPitch
    case 'up': return pitch >= SMALL && pitch <= LARGE && flatYaw
    case 'down': return -pitch >= SMALL && -pitch <= LARGE && flatYaw
  }
}

const deg = (rad: number) => Math.round((Math.abs(rad) * 180) / Math.PI)

/**
 * What to tell the person when the face is NOT yet in the requested pose (never repeats the pose text,
 * which is already on screen). Includes the measured angle so testers can calibrate YAW_SIGN / limits.
 */
export function poseHint(face: Pick<FaceObs, 'yaw' | 'pitch'>, pose: Pose): string {
  const yaw = face.yaw * YAW_SIGN
  const { pitch } = face
  const turn = `ซ้าย/ขวา ${deg(yaw)}°, ก้ม/เงย ${deg(pitch)}°`
  const flatPitch = Math.abs(pitch) <= LIMITS.frontMaxAngle
  const flatYaw = Math.abs(yaw) <= LIMITS.frontMaxAngle
  const axis = pose === 'left' ? yaw : pose === 'right' ? -yaw : pose === 'up' ? pitch : pose === 'down' ? -pitch : 0
  let text: string
  if (pose === 'front') text = 'หันหน้าตรงอีกนิด'
  else if ((pose === 'left' || pose === 'right') && !flatPitch) text = 'ให้หน้าตรงในแนวก้ม/เงยก่อน'
  else if ((pose === 'up' || pose === 'down') && !flatYaw) text = 'ให้หน้าตรงในแนวซ้าย/ขวาก่อน'
  else if (axis > LARGE) text = 'มากเกินไป ลดลงเล็กน้อย'
  else text = 'อีกนิด'
  return `${text} (${turn})`
}
