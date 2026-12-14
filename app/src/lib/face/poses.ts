// Enrolment poses: several angles of the same person. Pure, unit-tested.
import { LIMITS, YAW_SIGN, type FaceObs } from './quality'

export type Pose = 'front' | 'left' | 'right' | 'up' | 'down'
export const ENROLL_POSES: Pose[] = ['front', 'left', 'right', 'up', 'down']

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
