import { Quaternion, Vector3 } from 'three'

/**
 * 腕の動きは T ポーズ (腕を真横に伸ばした姿勢) を基準に計算している。
 * A ポーズのまま書き出された VRM でも同じ動きになるよう、基準姿勢の差を各ボーンの回転に足す。
 *
 * T ポーズのモデルでボーン i の向きを W_i にしたいとき、基準姿勢の向きが T ポーズから C_i ずれているモデルでは
 * 向きを W_i * C_i にすればよい。親の補正を打ち消すと、ローカル回転は C_親⁻¹ * q_i * C_i になる。
 */
export interface RestFix {
  parentInverse: Quaternion
  self: Quaternion
}

const FINGER_BONES = [
  'ThumbMetacarpal', 'ThumbProximal', 'ThumbDistal',
  ...['Index', 'Middle', 'Ring', 'Little'].flatMap((f) => ['Proximal', 'Intermediate', 'Distal'].map((j) => f + j))
]

/** これより小さいずれは T ポーズとみなす (約 1 度) */
const EPSILON = 0.017

/**
 * offset(name) は、そのボーンの基準姿勢での親からの位置 (VRM 1.0 の向き: 正面 +Z、左手 +X)。
 * 返すのは補正が要るボーンだけ。
 */
export function restFixes(offset: (name: string) => Vector3 | null): Map<string, RestFix> {
  const fixes = new Map<string, RestFix>()
  for (const side of ['left', 'right'] as const) {
    const axis = new Vector3(side === 'left' ? 1 : -1, 0, 0)
    // 子ボーンへの向きを T ポーズの向きへ回す回転。向きが測れないときは親と同じだけずれているとみなす
    const toT = (child: string, fallback: Quaternion) => {
      const d = offset(side + child)
      if (!d || d.lengthSq() < 1e-12) return fallback.clone()
      return new Quaternion().setFromUnitVectors(d.clone().normalize(), axis)
    }
    const upper = toT('LowerArm', new Quaternion())
    const lower = toT('Hand', upper)
    const hand = toT('MiddleProximal', lower)
    const add = (name: string, parent: Quaternion, self: Quaternion) => {
      if (angle(parent) < EPSILON && angle(self) < EPSILON) return
      fixes.set(side + name, { parentInverse: parent.clone().invert(), self: self.clone() })
    }
    add('UpperArm', new Quaternion(), upper)
    add('LowerArm', upper, lower)
    add('Hand', lower, hand)
    // 指は手と同じだけずれているとみなす (曲げる軸だけを手に合わせる)
    for (const name of FINGER_BONES) add(name, hand, hand)
  }
  return fixes
}

function angle(q: Quaternion) {
  return 2 * Math.acos(Math.min(1, Math.abs(q.w)))
}

/** T ポーズ基準のローカル回転 q を、そのモデル用に直す */
export function applyRestFix(q: Quaternion, fix: RestFix | undefined): Quaternion {
  if (!fix) return q
  return q.premultiply(fix.parentInverse).multiply(fix.self)
}
