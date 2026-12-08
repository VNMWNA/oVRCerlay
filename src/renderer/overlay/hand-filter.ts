import { Quaternion, Vector3 } from 'three'
import { clamp, cutoffFor, OneEuro } from '../../shared/motion.ts'
import type { HandSample, Vec3 } from '../../shared/types.ts'
import { palmRotation, type Side } from './arm.ts'

/** 腕と手の目標。向きはアバター座標 (x=本人の左, y=上, z=手前) */
export interface HandPose {
  /** 0 = 腕を下ろした姿勢, 1 = 認識した姿勢 */
  weight: number
  upper: Vec3
  lower: Vec3
  /** 手のひらの、基準姿勢からの回転 */
  palm: Quaternion
  /** 人差し指から小指まで、付け根から順に 3 関節ずつ (ラジアン) */
  curls: number[]
  thumb: number
}

/** 見失っても、この時間は腕を下ろさずに待つ (ms)。認識は手を速く振っただけでも途切れる */
const HOLD = 400
/** この時間続けて見えてから腕を上げる (ms)。一瞬だけの誤認識では動かさない */
const CONFIRM = 60
/** 腕を上げ下げするのにかける時間 (秒) */
const RAISE = 0.35
const LOWER = 0.5
/** 手のひらを返す速さの上限 (ラジアン/秒) */
const TURN = 12
/** 1 回でこれ以上 (ラジアン) 向きが変わったら裏表の誤認識を疑い、この時間 (ms) 続くまで従わない */
const FLIP = 1.6
const DOUBT = 200

const approach = (dt: number, tau: number) => 1 - Math.exp(-dt / tau)

/** 認識結果を、そのまま平均しても破綻しない数値の並び (腕の向き 2 つと曲げ角 13 個) にする */
function measure(points: Vector3[], { upper, lower }: HandSample): number[] {
  const line = (from: number, to: number) => points[to]!.clone().sub(points[from]!)
  const bend = (a: number, b: number, c: number) => line(a, b).angleTo(line(b, c))
  const curls = [5, 9, 13, 17].flatMap((base) => {
    const chain = [0, base, base + 1, base + 2, base + 3]
    return [0, 1, 2].map((j) => clamp(bend(chain[j]!, chain[j + 1]!, chain[j + 2]!) - (j === 0 ? 0.15 : 0.05), 0, 1.6))
  })
  const unit = (v: Vec3) => new Vector3(...v).normalize().toArray()
  return [...unit(upper), ...unit(lower), ...curls, clamp(bend(1, 2, 3), 0, 1)]
}

/** 片手分の認識結果 (毎秒 15 回ほど) のブレと途切れをならし、描画フレームごとの姿勢に補間する */
export class HandFilter {
  private readonly side: Side
  private readonly filters: OneEuro[] = []
  private target: number[] = []
  private value: number[] = []
  private readonly targetPalm = new Quaternion()
  private readonly palm = new Quaternion()
  /** 最後に従った手のひらの向き */
  private trusted: Quaternion | null = null
  private trustedAt = 0
  private since = -Infinity
  private seenAt = -Infinity
  private raise = 0

  constructor(side: Side) {
    this.side = side
  }

  onSample(sample: HandSample | null, smoothing: number, now: number) {
    if (!sample) return
    const gap = now - this.seenAt
    if (gap > HOLD) {
      this.since = now
      this.trusted = null
      for (const f of this.filters) f.reset()
    }
    this.seenAt = now
    const dt = clamp(gap / 1000, 0.005, 0.2)
    const cutoff = cutoffFor(smoothing)
    const points = sample.points.map((p) => new Vector3(...p))
    this.target = measure(points, sample).map((v, i) => (this.filters[i] ??= new OneEuro()).filter(v, dt, cutoff, 1.5))

    const palm = palmRotation(this.side, points[9]!.clone().sub(points[0]!), points[5]!.clone().sub(points[17]!))
    if (!palm || (this.trusted && palm.angleTo(this.trusted) > FLIP && now - this.trustedAt < DOUBT)) return
    if (!this.trusted) this.targetPalm.copy(palm)
    this.trusted = palm
    this.trustedAt = now
    // 回転にも One Euro と同じ考え方を使う。残りの角度が大きいほど速く追う
    const left = this.targetPalm.angleTo(palm)
    const alpha = 1 / (1 + 1 / (2 * Math.PI * (cutoff + 0.5 * (left / dt)) * dt))
    this.targetPalm.slerp(palm, alpha)
  }

  step(dt: number, now: number): HandPose | null {
    const raised = now - this.seenAt < HOLD && this.seenAt - this.since >= CONFIRM
    this.raise = clamp(this.raise + (raised ? dt / RAISE : -dt / LOWER))
    if (this.raise === 0) {
      // 次に見えたとき、前の姿勢から動き出さないようにする
      this.value = []
      return null
    }
    if (!this.value.length) {
      this.value = [...this.target]
      this.palm.copy(this.targetPalm)
    }
    const ease = approach(dt, 0.05)
    this.value = this.value.map((v, i) => v + (this.target[i]! - v) * ease)
    const left = this.palm.angleTo(this.targetPalm)
    if (left > 0) this.palm.rotateTowards(this.targetPalm, Math.min(left * ease, TURN * dt))
    return {
      weight: this.raise * this.raise * (3 - 2 * this.raise),
      upper: this.value.slice(0, 3) as Vec3,
      lower: this.value.slice(3, 6) as Vec3,
      palm: this.palm,
      curls: this.value.slice(6, 18),
      thumb: this.value[18]!
    }
  }
}
