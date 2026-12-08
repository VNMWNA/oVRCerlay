import { Matrix4, Quaternion, Vector3 } from 'three'
import { clamp } from '../../shared/motion.ts'

export type Side = 'left' | 'right'
/** 肩・肘・手首の回転 (正規化ボーン)。それぞれ親からの差分 */
export interface Arm {
  upper: Quaternion
  lower: Quaternion
  wrist: Quaternion
}

const identity = new Quaternion()
const matrix = new Matrix4()
/** 腕を真横に伸ばした基準姿勢での、指先の向き */
const outward = (side: Side) => new Vector3(side === 'left' ? 1 : -1, 0, 0)

/** 中指方向・人差し指側・その法線の 3 軸 */
function basis(forward: Vector3, across: Vector3): Quaternion | null {
  const f = forward.clone().normalize()
  const a = across.clone().normalize()
  a.addScaledVector(f, -a.dot(f))
  if (f.lengthSq() < 0.5 || a.lengthSq() < 1e-6) return null
  a.normalize()
  return new Quaternion().setFromRotationMatrix(matrix.makeBasis(f, a, new Vector3().crossVectors(f, a)))
}

/**
 * 手のひらの向きを、基準姿勢からの回転にする。指が一直線に重なって見えるなどで決まらないときは null
 * @param forward 手首→中指の付け根
 * @param across 小指→人差し指の付け根
 */
export function palmRotation(side: Side, forward: Vector3, across: Vector3): Quaternion | null {
  const rest = basis(outward(side), new Vector3(0, 0, 1))!
  return basis(forward, across)?.multiply(rest.invert()) ?? null
}

/** 上腕・前腕・手のひらの向きから、肩から手首までの回転を求める。parent は胸の向き */
export function solveArm(side: Side, parent: Quaternion, upperTo: Vector3, lowerTo: Vector3, palm: Quaternion | null): Arm {
  const axis = outward(side)
  const chain = parent.clone()
  const upper = new Quaternion().setFromUnitVectors(axis, upperTo.normalize().applyQuaternion(chain.clone().invert()))
  chain.multiply(upper)
  const lower = new Quaternion().setFromUnitVectors(axis, lowerTo.normalize().applyQuaternion(chain.clone().invert()))
  chain.multiply(lower)
  return { upper, lower, wrist: palm ? chain.invert().multiply(palm) : new Quaternion() }
}

/** 手首が曲がりきれない角度は途中で止める */
export function limitWrist(arm: Arm): Arm {
  const angle = 2 * Math.acos(clamp(Math.abs(arm.wrist.w)))
  if (angle > 1.5) arm.wrist.slerpQuaternions(identity, arm.wrist.clone(), 1.5 / angle)
  return arm
}

/**
 * 手首のひねりの一部を、本物の腕と同じように前腕へ移す。手の向きは変わらない。
 * 裏返しに近い角度ではわずかなブレで回る向きが入れ替わるので、直前のひねり (previous) に近いほうを選ぶ
 * @returns 今回のひねり (ラジアン)
 */
export function shareTwist({ lower, wrist }: Arm, previous: number): number {
  const full = 2 * Math.PI
  let twist = 2 * Math.atan2(wrist.x, wrist.w)
  twist -= Math.round((twist - previous) / full) * full
  // 回り続けて腕がねじ切れないようにする
  if (Math.abs(twist) > Math.PI + 0.6) twist -= Math.sign(twist) * full
  const share = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), twist * 0.6)
  lower.multiply(share)
  wrist.premultiply(share.invert())
  return twist
}
