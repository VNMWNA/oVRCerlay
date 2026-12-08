// 認識結果 → アバターの動きへの変換。DOM/Three.js に依存しない純粋な計算だけを置く。
import { isRecord } from './settings.ts'
import type { HandSample, MicFrame, MotionFrame, Vec3 } from './types.ts'

export const clamp = (v: number, min = 0, max = 1) => Math.min(max, Math.max(min, v))

/** 低速時は手ブレを抑え、速い動きには追従する One Euro フィルタ */
export class OneEuro {
  private value: number | null = null
  private speed = 0

  filter(x: number, dt: number, minCutoff: number, beta: number): number {
    // 一度でも NaN を取り込むと、以後ずっと戻らなくなる
    if (!Number.isFinite(x)) return this.value ?? 0
    if (this.value === null || dt <= 0) return (this.value ??= x)
    const alpha = (cutoff: number) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt))
    this.speed += alpha(1) * ((x - this.value) / dt - this.speed)
    this.value += alpha(minCutoff + beta * Math.abs(this.speed)) * (x - this.value)
    return this.value
  }

  reset() {
    this.value = null
    this.speed = 0
  }
}

/**
 * 描画の上限を守るための、次に描く時刻。
 * モニターの更新間隔と割り切れなくても平均が上限に揃うよう、前回の予定に足していく。大きく遅れたら今から数え直す
 */
export const nextDue = (due: number, now: number, interval: number) => (due + interval > now ? due : now) + interval

/** スムージング 0-1 → One Euro の最小カットオフ周波数 (Hz) */
export const cutoffFor = (smoothing: number) => 12 * Math.pow(0.04, clamp(smoothing))

type Quat = [x: number, y: number, z: number, w: number]

/** YXZ オイラー角 (yaw=Y, pitch=X, roll=Z) → 単位クォータニオン */
function quatFromEulerYXZ(yaw: number, pitch: number, roll: number): Quat {
  const cy = Math.cos(yaw * 0.5)
  const sy = Math.sin(yaw * 0.5)
  const cp = Math.cos(pitch * 0.5)
  const sp = Math.sin(pitch * 0.5)
  const cr = Math.cos(roll * 0.5)
  const sr = Math.sin(roll * 0.5)
  return [
    sp * cy * cr + cp * sy * sr,
    cp * sy * cr - sp * cy * sr,
    cp * cy * sr - sp * sy * cr,
    cp * cy * cr + sp * sy * sr
  ]
}

function decomposeRotationYXZ(
  r00: number, r20: number, r02: number, r10: number, r11: number, r12: number, r22: number
): { yaw: number; pitch: number; roll: number } {
  const pitch = Math.asin(clamp(-r12, -1, 1))
  if (Math.abs(r12) < 0.9999) {
    return { pitch, yaw: Math.atan2(r02, r22), roll: Math.atan2(r10, r11) }
  }
  // ジンバルロック近傍 (|pitch| ≈ 90°) では atan2(0, 0) を避けて yaw に寄せる
  return { pitch, yaw: Math.atan2(-r20, r00), roll: 0 }
}

function eulerFromQuatYXZ([x, y, z, w]: Quat): { yaw: number; pitch: number; roll: number } {
  const r00 = 1 - 2 * (y * y + z * z)
  const r10 = 2 * (x * y + z * w)
  const r20 = 2 * (x * z - y * w)
  const r02 = 2 * (x * z + y * w)
  const r11 = 1 - 2 * (x * x + z * z)
  const r12 = 2 * (y * z - x * w)
  const r22 = 1 - 2 * (x * x + y * y)
  return decomposeRotationYXZ(r00, r20, r02, r10, r11, r12, r22)
}

/** a^* * b (単位クォータニオン a の逆回転を左から掛ける) */
function quatInvMul([ax, ay, az, aw]: Quat, [bx, by, bz, bw]: Quat): Quat {
  const ix = -ax
  const iy = -ay
  const iz = -az
  const iw = aw
  return [
    iw * bx + ix * bw + iy * bz - iz * by,
    iw * by - ix * bz + iy * bw + iz * bx,
    iw * bz + ix * by - iy * bx + iz * bw,
    iw * bw - ix * bx - iy * by - iz * bz
  ]
}

/** 単位クォータニオン q の逆回転でベクトル v を回す */
function rotateVecByInvQuat([qx, qy, qz, qw]: Quat, [vx, vy, vz]: Vec3): Vec3 {
  const ix = -qx
  const iy = -qy
  const iz = -qz
  const tx = 2 * (iy * vz - iz * vy)
  const ty = 2 * (iz * vx - ix * vz)
  const tz = 2 * (ix * vy - iy * vx)
  return [
    vx + qw * tx + (iy * tz - iz * ty),
    vy + qw * ty + (iz * tx - ix * tz),
    vz + qw * tz + (ix * ty - iy * tx)
  ]
}

/** 列優先 4x4 行列 (MediaPipe の facialTransformationMatrix) を YXZ オイラー角と位置に分解 */
export function decomposeFaceMatrix(m: ArrayLike<number>): { yaw: number; pitch: number; roll: number; position: Vec3 } {
  const s0 = Math.hypot(m[0]!, m[1]!, m[2]!) || 1
  const s1 = Math.hypot(m[4]!, m[5]!, m[6]!) || 1
  const s2 = Math.hypot(m[8]!, m[9]!, m[10]!) || 1
  const angles = decomposeRotationYXZ(
    m[0]! / s0,
    m[2]! / s0,
    m[8]! / s2,
    m[1]! / s0,
    m[5]! / s1,
    m[9]! / s2,
    m[10]! / s2
  )
  return { ...angles, position: [m[12]!, m[13]!, m[14]!] }
}

const SIDE = /(Left|Right)$/
const swapSide = (name: string) => name.replace(SIDE, (s) => (s === 'Left' ? 'Right' : 'Left'))
const flipX = ([x, y, z]: Vec3): Vec3 => [-x, y, z]

const mirrorHand = (h: HandSample | null): HandSample | null =>
  h && { points: h.points.map(flipX), upper: flipX(h.upper), lower: flipX(h.lower) }

/** 鏡のように左右を入れ替える */
export function mirrorFrame(f: MotionFrame): MotionFrame {
  let mirroredShapes: Record<string, number> | undefined
  if (f.face) {
    mirroredShapes = {}
    const src = f.face.shapes
    // mouthLeft/mouthRight も含め、末尾の Left/Right を入れ替えればよい
    for (const k in src) mirroredShapes[swapSide(k)] = src[k]!
  }
  return {
    face: f.face && {
      yaw: -f.face.yaw,
      pitch: f.face.pitch,
      roll: -f.face.roll,
      position: flipX(f.face.position),
      shapes: mirroredShapes!
    },
    body: f.body && { roll: -f.body.roll, yaw: -f.body.yaw },
    leftHand: mirrorHand(f.rightHand),
    rightHand: mirrorHand(f.leftHand)
  }
}

export const NEUTRAL_MODES = ['camera', 'arkit', 'vision', 'vision-front', 'vision-back'] as const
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

export interface Vowels {
  aa: number
  ih: number
  ou: number
  ee: number
  oh: number
}
export const VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'] as const
export const SILENT: Vowels = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 }

const limitVowels = (v: Vowels): Vowels => {
  const total = v.aa + v.ih + v.ou + v.ee + v.oh
  if (total <= 1) return v
  const scale = 1 / total
  return { aa: v.aa * scale, ih: v.ih * scale, ou: v.ou * scale, ee: v.ee * scale, oh: v.oh * scale }
}

export function vowelsFromCamera(delta: (name: string) => number, sensitivity: number): Vowels {
  const open = clamp(delta('jawOpen') * 1.8 * sensitivity)
  const round = clamp(Math.max(delta('mouthFunnel') * 2, delta('mouthPucker') * 1.2) * sensitivity)
  const stretch = (delta('mouthStretchLeft') + delta('mouthStretchRight')) / 2
  const smile = (delta('mouthSmileLeft') + delta('mouthSmileRight')) / 2
  const wide = clamp(Math.max(stretch * 1.5, smile * 0.6) * sensitivity)
  return limitVowels({
    aa: open * (1 - round) * (1 - wide * 0.5),
    oh: open * round,
    ou: (1 - open) * round * 0.8,
    ee: open * wide * 0.5,
    // 口を閉じた笑顔で「い」にならないよう、少し開いたときだけ効かせる
    ih: (1 - open) * wide * clamp(open * 5) * 0.6
  })
}

export function vowelsFromMic(mic: MicFrame): Vowels {
  const { level, brightness } = mic
  const dark = clamp(1 - brightness * 2.5)
  const bright = clamp((brightness - 0.6) * 2.5)
  return limitVowels({
    aa: level * (1 - dark) * (1 - bright),
    oh: level * dark * 0.7,
    ou: level * dark * 0.3,
    ee: level * bright * 0.4,
    ih: level * bright * 0.6
  })
}

/**
 * camera: 顔が見えている間はカメラ、見失ったらマイク
 * mic:    マイクが動いていればマイク、なければカメラ
 * both:   大きく開いているほうを採用
 */
export function mixVowels(mode: 'camera' | 'mic' | 'both', camera: Vowels | null, mic: Vowels | null): Vowels {
  if (!camera || !mic) return camera ?? mic ?? SILENT
  if (mode === 'camera') return camera
  if (mode === 'mic') return mic
  return limitVowels({
    aa: Math.max(camera.aa, mic.aa),
    ih: Math.max(camera.ih, mic.ih),
    ou: Math.max(camera.ou, mic.ou),
    ee: Math.max(camera.ee, mic.ee),
    oh: Math.max(camera.oh, mic.oh)
  })
}

/** まばたきの差分 → まぶたの閉じ具合。認識値は 1 まで届かないので引き伸ばす */
export const blinkAmount = (delta: number, sensitivity: number) => clamp(((delta - 0.1) / 0.4) * sensitivity)

/** dBFS を無音しきい値から 0-1 に */
export const micLevel = (rms: number, gate: number, gain: number) =>
  clamp(((20 * Math.log10(Math.max(rms, 1e-6)) - gate) / 35) * gain)
