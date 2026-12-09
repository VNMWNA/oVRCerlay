import { Matrix4, Quaternion, Vector3 } from 'three'
import { clamp } from '../../shared/math.ts'
import type { Side } from '../../shared/motion.ts'

/** 肩・肘・手首の回転 (正規化ボーン)。それぞれ親からの差分 */
export interface Arm {
  upper: Quaternion
  lower: Quaternion
  wrist: Quaternion
}

const IDENTITY = new Quaternion()
const X_AXIS = new Vector3(1, 0, 0)
const Y_AXIS = new Vector3(0, 1, 0)
const Z_AXIS = new Vector3(0, 0, 1)
const OUTWARD: Record<Side, Vector3> = { left: new Vector3(1, 0, 0), right: new Vector3(-1, 0, 0) }
/** 解剖学的な肘の最大屈曲角 (約 149°) */
const MAX_ELBOW_BEND = 2.6

// 毎フレーム呼ばれる一時オブジェクトはモジュール内で使い回す (返り値は毎回新しい Quaternion を返す)
const _m = new Matrix4()
const _f = new Vector3()
const _a = new Vector3()
const _n = new Vector3()
const _u = new Vector3()
const _l = new Vector3()
const _lLocal = new Vector3()
const _bend = new Vector3()
const _refPole = new Vector3()
const _flex = new Vector3()
const _xAxis = new Vector3()
const _yAxis = new Vector3()
const _zAxis = new Vector3()
const _qParentInv = new Quaternion()
const _qTmp = new Quaternion()
const _qChain = new Quaternion()

/** 中指方向・人差し指側・その法線の 3 軸 */
function basis(forward: Vector3, across: Vector3): Quaternion | null {
  if (forward.lengthSq() < 1e-8 || across.lengthSq() < 1e-8) return null
  _f.copy(forward).normalize()
  _a.copy(across).normalize()
  _a.addScaledVector(_f, -_a.dot(_f))
  if (_a.lengthSq() < 1e-6) return null
  _a.normalize()
  _n.crossVectors(_f, _a)
  return new Quaternion().setFromRotationMatrix(_m.makeBasis(_f, _a, _n))
}

const REST_PALM_INV: Record<Side, Quaternion> = {
  left: basis(OUTWARD.left, Z_AXIS)!.invert(),
  right: basis(OUTWARD.right, Z_AXIS)!.invert()
}

/**
 * 手のひらの向きを、基準姿勢からの回転にする。指が一直線に重なって見えるなどで決まらないときは null
 * @param forward 手首→中指の付け根
 * @param across 小指→人差し指の付け根
 */
export function palmRotation(side: Side, forward: Vector3, across: Vector3): Quaternion | null {
  return basis(forward, across)?.multiply(REST_PALM_INV[side]) ?? null
}

/**
 * 上腕・前腕・手のひらの向きから、肩から手首までの回転を求める。parent は肩/胸の向き。
 * 肘は VRM の解剖学的な 1 軸ヒンジ (Y 軸屈曲) で曲がるよう、上腕のひねり (上腕骨内外旋) で屈曲平面を揃える。
 */
export function solveArm(side: Side, parent: Quaternion, upperTo: Vector3, lowerTo: Vector3, palm: Quaternion | null): Arm {
  const s = side === 'left' ? 1 : -1
  const axis = OUTWARD[side]
  _qParentInv.copy(parent).invert()

  if (upperTo.lengthSq() < 1e-8) _u.set(0.15 * s, -0.95, 0.15)
  else _u.copy(upperTo)
  _u.normalize().applyQuaternion(_qParentInv).normalize()

  if (lowerTo.lengthSq() < 1e-8) _l.copy(_u)
  else _l.copy(lowerTo).normalize().applyQuaternion(_qParentInv).normalize()

  // 肘がほぼ伸び切っているときの基準屈曲方向 (胸に対して前方やや上)
  _refPole.set(0, 0.25, 1)
  _refPole.addScaledVector(_u, -_refPole.dot(_u))
  if (_refPole.lengthSq() < 1e-4) {
    _refPole.set(-s, 0, 0).addScaledVector(_u, _u.x * s)
  }
  _refPole.normalize()

  // 前腕の曲げ成分 (上腕に垂直な方向) を VRM T-Pose の肘屈曲方向 (+Z) に合わせる
  _bend.copy(_l).addScaledVector(_u, -_l.dot(_u))
  const bendSin = _bend.length()
  const t = clamp((bendSin - 0.05) / 0.17)
  const w = t * t * (3 - 2 * t)
  if (w > 0 && bendSin > 1e-6) {
    _bend.multiplyScalar(1 / bendSin)
    if (_refPole.dot(_bend) < -0.98) {
      _flex.crossVectors(_u, _refPole).normalize().multiplyScalar(0.15).add(_refPole).lerp(_bend, w)
    } else {
      _flex.copy(_refPole).lerp(_bend, w)
    }
    _flex.addScaledVector(_u, -_flex.dot(_u))
    if (_flex.lengthSq() < 1e-6) _flex.copy(_bend)
    _flex.normalize()
  } else {
    _flex.copy(_refPole)
  }

  // 右手系基底: 左腕は +X=上腕方向 / 右腕は -X=上腕方向 (+X=-u)、+Z=肘屈曲方向、+Y=Z×X
  _xAxis.copy(_u).multiplyScalar(s)
  _zAxis.copy(_flex)
  _yAxis.crossVectors(_zAxis, _xAxis).normalize()
  const upper = new Quaternion().setFromRotationMatrix(_m.makeBasis(_xAxis, _yAxis, _zAxis))

  _lLocal.copy(_l).applyQuaternion(_qTmp.copy(upper).invert()).normalize()
  const bendAngle = Math.acos(clamp(_lLocal.x * s, -1, 1))
  const lower =
    w >= 0.999
      ? new Quaternion().setFromAxisAngle(Y_AXIS, -s * Math.min(bendAngle, MAX_ELBOW_BEND))
      : new Quaternion().setFromUnitVectors(axis, _lLocal)

  _qChain.copy(parent).multiply(upper).multiply(lower)
  const wrist = palm ? new Quaternion().copy(_qChain).invert().multiply(palm) : new Quaternion()
  return { upper, lower, wrist }
}

/** 手首が曲がりきれない角度は途中で止める */
export function limitWrist(arm: Arm): Arm {
  const angle = 2 * Math.acos(clamp(Math.abs(arm.wrist.w)))
  if (angle > 1.5) {
    _qTmp.copy(arm.wrist)
    arm.wrist.slerpQuaternions(IDENTITY, _qTmp, 1.5 / angle)
  }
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
  // 回り続けて腕がねじ切れないようにする (180° 返しでは跳ねないよう 270° まで余裕を持たせる)
  if (Math.abs(twist) > Math.PI * 1.5) twist -= Math.sign(twist) * full
  // 解剖学的にも回内・回外の大半は手首ではなく前腕 (橈骨・尺骨) で担う
  _qTmp.setFromAxisAngle(X_AXIS, twist * 0.7)
  lower.multiply(_qTmp)
  wrist.premultiply(_qTmp.invert())
  return twist
}
