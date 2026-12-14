// 腕の 2 ボーン解析 IK (肩→肘→手首)。認識した手首の位置から、上腕と前腕の向きを求める。
// DOM/Three.js に依存しない純粋な 3D 計算。iOS の VisionPoseEstimator.swift にも同じ計算がある。
// 求めた向きをボーンの回転に直すのは avatar/arm-rotation.ts
import { clamp } from '../../shared/math.ts'
import type { Side, Vec3 } from '../../shared/motion.ts'

function smoothStep(lo: number, hi: number, x: number) {
  const t = clamp((x - lo) / (hi - lo))
  return t * t * (3 - 2 * t)
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const len = (v: Vec3) => Math.hypot(v[0], v[1], v[2])
const normalize = (v: Vec3): Vec3 => {
  const n = len(v)
  return n > 1e-8 ? [v[0] / n, v[1] / n, v[2] / n] : [0, 0, 0]
}

/** v から axis 成分を取り除いて単位ベクトルにする。平行に近ければ null */
function orthogonalize(v: Vec3, axis: Vec3): Vec3 | null {
  const proj = dot(v, axis)
  const ox = v[0] - proj * axis[0]
  const oy = v[1] - proj * axis[1]
  const oz = v[2] - proj * axis[2]
  const n = Math.hypot(ox, oy, oz)
  return n > 1e-5 ? [ox / n, oy / n, oz / n] : null
}

export interface TwoBoneArmInput {
  side: Side
  /** アバター座標 (x=本人の左, y=上, z=手前) */
  shoulder: Vec3
  wrist: Vec3
  upperLength: number
  lowerLength: number
  /** 姿勢推定から得られた肘位置 (任意) */
  observedElbow?: Vec3 | null
  /** 0 = 自然な解剖学的肘ポールのみ, 1 = 観測された肘の向きを優先 (最大 0.85 に制限して破綻を防ぐ) */
  elbowConfidence?: number
}

export interface TwoBoneArmResult {
  elbow: Vec3
  upper: Vec3
  lower: Vec3
}

/**
 * 肩・手首・腕長から、肘が画面外にあっても破綻しない 3D 上腕/前腕ベクトルを余弦定理で求める。
 * 肘が鮮明に映っているときは、観測した肘の方向を自然な重力/外側ポールと滑らかにブレンドする。
 */
export function solveTwoBoneArm(input: TwoBoneArmInput): TwoBoneArmResult {
  const { side, shoulder, wrist, observedElbow } = input
  const s = side === 'left' ? 1 : -1
  const l1 = Math.max(1e-3, input.upperLength)
  const l2 = Math.max(1e-3, input.lowerLength)
  const toWrist = sub(wrist, shoulder)
  const dist = len(toWrist)

  if (dist < 1e-4) {
    const upper: Vec3 = [0.15 * s * l1, -0.95 * l1, 0.1 * l1]
    const lower: Vec3 = [-0.1 * s * l2, 0.8 * l2, 0.55 * l2]
    return {
      elbow: [shoulder[0] + upper[0], shoulder[1] + upper[1], shoulder[2] + upper[2]],
      upper,
      lower
    }
  }

  const dir: Vec3 = [toWrist[0] / dist, toWrist[1] / dist, toWrist[2] / dist]
  // 完全に伸び切って関節がロックしたり、肩の内側に潰れたりしないよう届く範囲に収める
  const minDist = Math.abs(l1 - l2) + 0.04 * (l1 + l2)
  const maxDist = (l1 + l2) * 0.992
  const reach = clamp(dist, minDist, maxDist)
  const cosA = clamp((l1 * l1 + reach * reach - l2 * l2) / (2 * l1 * reach), -1, 1)
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA))

  // 自然な肘の向き: 下向き・やや外側・やや後ろ。手を胸の前へ交差させるときはさらに外側へ逃がす
  const crossing = smoothStep(-0.2, 0.2, -toWrist[0] * s / l1)
  const naturalPref: Vec3 = [(0.45 + 0.15 * crossing) * s, -1, -0.35 + 0.1 * crossing]
  const fallbackPref: Vec3 = [0.5 * s, 0, -1.0]
  const natPerp = orthogonalize(naturalPref, dir) ?? orthogonalize(fallbackPref, dir) ?? [s, 0, 0]

  let pole = natPerp
  const conf = clamp(input.elbowConfidence ?? 0, 0, 0.85)
  if (observedElbow && conf > 0.01) {
    const obsVec = sub(observedElbow, shoulder)
    const obsProj = dot(obsVec, dir)
    const obsPerpLen = Math.hypot(
      obsVec[0] - obsProj * dir[0],
      obsVec[1] - obsProj * dir[1],
      obsVec[2] - obsProj * dir[2]
    )
    const obsPerp = orthogonalize(obsVec, dir)
    if (obsPerp) {
      // 観測肘が解剖学的に不自然な真逆方向 (+180°) を指しているときは重みを抑えて反転を防ぐ
      const align = dot(obsPerp, natPerp)
      const bendWeight = smoothStep(0.04, 0.16, obsPerpLen / l1)
      const safeConf = conf * bendWeight * (0.35 + 0.65 * smoothStep(-0.75, -0.25, align))
      const bx = natPerp[0] * (1 - safeConf) + obsPerp[0] * safeConf
      const by = natPerp[1] * (1 - safeConf) + obsPerp[1] * safeConf
      const bz = natPerp[2] * (1 - safeConf) + obsPerp[2] * safeConf
      pole = orthogonalize([bx, by, bz], dir) ?? natPerp
    }
  }

  const elbow: Vec3 = [
    shoulder[0] + dir[0] * (l1 * cosA) + pole[0] * (l1 * sinA),
    shoulder[1] + dir[1] * (l1 * cosA) + pole[1] * (l1 * sinA),
    shoulder[2] + dir[2] * (l1 * cosA) + pole[2] * (l1 * sinA)
  ]
  const clampedWrist: Vec3 = [
    shoulder[0] + dir[0] * reach,
    shoulder[1] + dir[1] * reach,
    shoulder[2] + dir[2] * reach
  ]
  return {
    elbow,
    upper: normalize(sub(elbow, shoulder)),
    lower: normalize(sub(clampedWrist, elbow))
  }
}
