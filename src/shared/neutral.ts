// 基準姿勢。正面を向いた無表情の状態を覚えておき、そこからの差分でアバターを動かす
import { isRecord } from './guards.ts'
import { clamp } from './math.ts'
import type { MotionFrame, Vec3 } from './motion.ts'
import { eulerFromQuatYXZ, quatFromEulerYXZ, quatInvMul, rotateVecByInvQuat, type Quat } from './rotation.ts'

/** iPhone のトラッキング方式。iOS アプリが送ってくる名前 */
export const IPHONE_MODES = ['arkit', 'vision', 'vision-front', 'vision-back'] as const
export type IphoneMode = (typeof IPHONE_MODES)[number]

/** 基準姿勢を取ったカメラ。camera は PC の Webカメラ */
export const NEUTRAL_MODES = ['camera', ...IPHONE_MODES] as const
export type NeutralMode = (typeof NEUTRAL_MODES)[number]

export interface Neutral {
  /** どのトラッキング方式で取得した基準姿勢か（カメラや方式が変わったら取り直す） */
  mode?: NeutralMode
  yaw: number
  pitch: number
  roll: number
  position: Vec3
  shapes: Record<string, number>
  bodyRoll: number
  bodyYaw: number
}

/** 集めたコマの平均を基準姿勢にする。顔が映ったコマが足りなければ null */
export function averageNeutral(frames: MotionFrame[]): Neutral | null {
  const faces = frames.flatMap((f) => f.face ?? [])
  if (faces.length < 5) return null
  const bodies = frames.flatMap((f) => f.body ?? [])
  const mean = <T>(list: T[], pick: (v: T) => number) =>
    list.length ? list.reduce((sum, v) => sum + pick(v), 0) / list.length : 0
  const circularMean = <T>(list: T[], pick: (v: T) => number) => {
    if (!list.length) return 0
    let sinSum = 0
    let cosSum = 0
    for (const v of list) {
      const a = pick(v)
      sinSum += Math.sin(a)
      cosSum += Math.cos(a)
    }
    return Math.atan2(sinSum, cosSum)
  }
  // 顔の向きは SO(3) 上でクォータニオン平均を取り、オイラー角の折り返しや軸結合を防ぐ
  let qx = 0
  let qy = 0
  let qz = 0
  let qw = 0
  let ref: Quat | null = null
  for (const face of faces) {
    const q = quatFromEulerYXZ(face.yaw, face.pitch, face.roll)
    if (!ref) ref = q
    const sign = q[0] * ref[0] + q[1] * ref[1] + q[2] * ref[2] + q[3] * ref[3] < 0 ? -1 : 1
    qx += q[0] * sign
    qy += q[1] * sign
    qz += q[2] * sign
    qw += q[3] * sign
  }
  const qNorm = Math.hypot(qx, qy, qz, qw) || 1
  const avgAngles = eulerFromQuatYXZ([qx / qNorm, qy / qNorm, qz / qNorm, qw / qNorm])
  // まばたきが混ざっても基準がずれないよう、表情は中央値を使う
  const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1]!
  const shapes: Record<string, number> = {}
  for (const k of Object.keys(faces[0]!.shapes)) {
    shapes[k] = median(faces.map((f) => f.shapes[k] ?? 0))
  }
  return {
    yaw: avgAngles.yaw,
    pitch: avgAngles.pitch,
    roll: avgAngles.roll,
    position: [mean(faces, (f) => f.position[0]), mean(faces, (f) => f.position[1]), mean(faces, (f) => f.position[2])],
    shapes,
    bodyRoll: circularMean(bodies, (b) => b.roll),
    bodyYaw: circularMean(bodies, (b) => b.yaw)
  }
}

const wrapAngle = (a: number) => a - Math.round(a / (2 * Math.PI)) * 2 * Math.PI

/** 基準姿勢からの差分に直す。回転と位置は SO(3) の相対変換でカメラの設置傾きを取り除き、表情は基準値との差を 0-1 に引き伸ばす */
export function applyNeutral(f: MotionFrame, n: Neutral): MotionFrame {
  let face: MotionFrame['face'] = null
  if (f.face) {
    const qNeutral = quatFromEulerYXZ(n.yaw, n.pitch, n.roll)
    const qCurrent = quatFromEulerYXZ(f.face.yaw, f.face.pitch, f.face.roll)
    const rel = eulerFromQuatYXZ(quatInvMul(qNeutral, qCurrent))
    const dp: Vec3 = [
      f.face.position[0] - n.position[0],
      f.face.position[1] - n.position[1],
      f.face.position[2] - n.position[2]
    ]
    const shapes: Record<string, number> = {}
    const src = f.face.shapes
    for (const k in src) {
      // 基準が高すぎると動かなくなるので上限を設ける
      const base = clamp(n.shapes[k] ?? 0, 0, 0.6)
      shapes[k] = clamp((src[k]! - base) / (1 - base))
    }
    face = {
      yaw: rel.yaw,
      pitch: rel.pitch,
      roll: rel.roll,
      position: rotateVecByInvQuat(qNeutral, dp),
      shapes
    }
  }
  return {
    ...f,
    face,
    body: f.body && { roll: wrapAngle(f.body.roll - n.bodyRoll), yaw: wrapAngle(f.body.yaw - n.bodyYaw) }
  }
}

/** 保存ファイルから読んだ値が基準姿勢として使えるか */
export function isNeutral(v: unknown): v is Neutral {
  if (!isRecord(v)) return false
  const n = v
  const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
  const validMode = n.mode === undefined || (typeof n.mode === 'string' && (NEUTRAL_MODES as readonly string[]).includes(n.mode))
  return (
    validMode &&
    [n.yaw, n.pitch, n.roll, n.bodyRoll, n.bodyYaw].every(num) &&
    Array.isArray(n.position) &&
    n.position.length === 3 &&
    n.position.every(num) &&
    isRecord(n.shapes) &&
    Object.values(n.shapes).every((x) => num(x) && x >= 0 && x <= 1)
  )
}
