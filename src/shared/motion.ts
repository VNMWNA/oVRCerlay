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

/** 列優先 4x4 行列 (MediaPipe の facialTransformationMatrix) を YXZ オイラー角と位置に分解 */
export function decomposeFaceMatrix(m: ArrayLike<number>): { yaw: number; pitch: number; roll: number; position: Vec3 } {
  const scale = Math.hypot(m[0]!, m[1]!, m[2]!) || 1
  const r = (row: number, col: number) => m[col * 4 + row]! / scale
  return {
    pitch: Math.asin(clamp(-r(1, 2), -1, 1)),
    yaw: Math.atan2(r(0, 2), r(2, 2)),
    roll: Math.atan2(r(1, 0), r(1, 1)),
    position: [m[12]!, m[13]!, m[14]!]
  }
}

const SIDE = /(Left|Right)$/
const swapSide = (name: string) => name.replace(SIDE, (s) => (s === 'Left' ? 'Right' : 'Left'))
const flipX = ([x, y, z]: Vec3): Vec3 => [-x, y, z]

const mirrorHand = (h: HandSample | null): HandSample | null =>
  h && { points: h.points.map(flipX), upper: flipX(h.upper), lower: flipX(h.lower) }

/** 鏡のように左右を入れ替える */
export function mirrorFrame(f: MotionFrame): MotionFrame {
  return {
    face: f.face && {
      yaw: -f.face.yaw,
      pitch: f.face.pitch,
      roll: -f.face.roll,
      position: flipX(f.face.position),
      // mouthLeft/mouthRight も含め、末尾の Left/Right を入れ替えればよい
      shapes: Object.fromEntries(Object.entries(f.face.shapes).map(([k, v]) => [swapSide(k), v]))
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
  // まばたきが混ざっても基準がずれないよう、表情は中央値を使う
  const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1]!
  return {
    yaw: mean(faces, (f) => f.yaw),
    pitch: mean(faces, (f) => f.pitch),
    roll: mean(faces, (f) => f.roll),
    position: [0, 1, 2].map((i) => mean(faces, (f) => f.position[i]!)) as Vec3,
    shapes: Object.fromEntries(
      Object.keys(faces[0]!.shapes).map((k) => [k, median(faces.map((f) => f.shapes[k] ?? 0))])
    ),
    bodyRoll: mean(bodies, (b) => b.roll),
    bodyYaw: mean(bodies, (b) => b.yaw)
  }
}

/** 基準姿勢からの差分に直す。表情は基準値との差を 0-1 に引き伸ばす */
export function applyNeutral(f: MotionFrame, n: Neutral): MotionFrame {
  return {
    ...f,
    face: f.face && {
      yaw: f.face.yaw - n.yaw,
      pitch: f.face.pitch - n.pitch,
      roll: f.face.roll - n.roll,
      position: f.face.position.map((v, i) => v - n.position[i]!) as Vec3,
      shapes: Object.fromEntries(
        Object.entries(f.face.shapes).map(([k, v]) => {
          // 基準が高すぎると動かなくなるので上限を設ける
          const base = clamp(n.shapes[k] ?? 0, 0, 0.6)
          return [k, clamp((v - base) / (1 - base))]
        })
      )
    },
    body: f.body && { roll: f.body.roll - n.bodyRoll, yaw: f.body.yaw - n.bodyYaw }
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
  const total = VOWELS.reduce((sum, k) => sum + v[k], 0)
  const scale = total > 1 ? 1 / total : 1
  return Object.fromEntries(VOWELS.map((k) => [k, v[k] * scale])) as unknown as Vowels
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
  return limitVowels(
    Object.fromEntries(VOWELS.map((k) => [k, Math.max(camera[k], mic[k])])) as unknown as Vowels
  )
}

/** まばたきの差分 → まぶたの閉じ具合。認識値は 1 まで届かないので引き伸ばす */
export const blinkAmount = (delta: number, sensitivity: number) => clamp(((delta - 0.1) / 0.4) * sensitivity)

/** dBFS を無音しきい値から 0-1 に */
export const micLevel = (rms: number, gate: number, gain: number) =>
  clamp(((20 * Math.log10(Math.max(rms, 1e-6)) - gate) / 35) * gain)
