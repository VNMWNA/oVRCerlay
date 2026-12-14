import { Quaternion, Vector3 } from 'three'
import { clamp } from '../../shared/math.ts'
import type { HandSample, Side, Vec3 } from '../../shared/motion.ts'
import { palmRotation } from './arm-rotation.ts'
import { approach, cutoffFor, OneEuro } from './smoothing.ts'

/** 腕と手の目標。向きはアバター座標 (x=本人の左, y=上, z=手前) */
export interface HandPose {
  /** 0 = 腕を下ろした姿勢, 1 = 認識した姿勢 */
  weight: number
  upper: Vec3
  lower: Vec3
  /** 手のひらの、基準姿勢からの回転 */
  palm: Quaternion
  palmWeight: number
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
const FINGER_BASES = [5, 9, 13, 17] as const
const MEASURE_COUNT = 19

// onSample ごとの一時 Vector3 確保を避けるスクラッチ
const _v1 = new Vector3()
const _v2 = new Vector3()
const _cross = new Vector3()
const _fwd = new Vector3()
const _across = new Vector3()
const _flexAxis = new Vector3()
const _unit = new Vector3()

function setDiff(out: Vector3, pts: Vec3[], from: number, to: number) {
  const a = pts[from]!
  const b = pts[to]!
  return out.set(b[0] - a[0], b[1] - a[1], b[2] - a[2])
}

/** 認識結果を、そのまま平均しても破綻しない数値の並び (腕の向き 2 つと曲げ角 13 個) にする */
function measureInto(side: Side, sample: HandSample, out: number[]) {
  const pts = sample.points
  const s = side === 'left' ? 1 : -1

  _unit.set(sample.upper[0], sample.upper[1], sample.upper[2])
  if (_unit.lengthSq() > 1e-8) _unit.normalize()
  else _unit.set(0, 0, 0)
  out[0] = _unit.x
  out[1] = _unit.y
  out[2] = _unit.z

  _unit.set(sample.lower[0], sample.lower[1], sample.lower[2])
  if (_unit.lengthSq() > 1e-8) _unit.normalize()
  else _unit.set(0, 0, 0)
  out[3] = _unit.x
  out[4] = _unit.y
  out[5] = _unit.z

  if (!pts.length) return

  // 指が手のひら側へ曲がる回転軸 (-s * across) を求め、反り (過伸展) を内曲げと誤認しないようにする
  setDiff(_across, pts, 17, 5)
  const hasFlexAxis = _across.lengthSq() > 1e-8
  if (hasFlexAxis) _flexAxis.copy(_across).normalize().multiplyScalar(-s)

  const bend = (a: number, b: number, c: number, rejectHyperextension: boolean) => {
    setDiff(_v1, pts, a, b)
    setDiff(_v2, pts, b, c)
    const l1 = _v1.length()
    const l2 = _v2.length()
    if (l1 < 1e-6 || l2 < 1e-6) return 0
    const angle = Math.acos(clamp(_v1.dot(_v2) / (l1 * l2), -1, 1))
    if (rejectHyperextension && hasFlexAxis && angle < 0.8) {
      _cross.crossVectors(_v1, _v2)
      // 明確に甲側へ反っているときだけ 0 扱い
      if (_cross.dot(_flexAxis) < -0.12 * l1 * l2) return 0
    }
    return angle
  }

  let idx = 6
  for (let f = 0; f < 4; f++) {
    const base = FINGER_BASES[f]!
    // 0 -> base -> base+1 -> base+2 -> base+3
    const c0 = bend(0, base, base + 1, true)
    const c1 = bend(base, base + 1, base + 2, false)
    const c2 = bend(base + 1, base + 2, base + 3, false)
    out[idx++] = clamp(c0 - 0.15, 0, 1.6)
    out[idx++] = clamp(c1 - 0.05, 0, 1.6)
    out[idx++] = clamp(c2 - 0.05, 0, 1.6)
  }
  // 親指は MP (1-2-3) と IP (2-3-4) の両方を反映する
  const thumbMp = bend(1, 2, 3, false)
  const thumbIp = bend(2, 3, 4, false)
  out[18] = clamp(thumbMp * 0.75 + thumbIp * 0.45, 0, 1.1)
}

/** 片手分の認識結果 (毎秒 15 回ほど) のブレと途切れをならし、描画フレームごとの姿勢に補間する */
export class HandFilter {
  private readonly side: Side
  private readonly filters: OneEuro[] = Array.from({ length: MEASURE_COUNT }, () => new OneEuro())
  private readonly raw: number[] = new Array<number>(MEASURE_COUNT).fill(0)
  private readonly target: number[] = new Array<number>(MEASURE_COUNT).fill(0)
  private readonly value: number[] = new Array<number>(MEASURE_COUNT).fill(0)
  private hasValue = false
  private readonly targetPalm = new Quaternion()
  private readonly palm = new Quaternion()
  /** 最後に従った手のひらの向き */
  private trusted: Quaternion | null = null
  private trustedAt = 0
  private since = -Infinity
  private seenAt = -Infinity
  private raise = 0
  private palmAt = -Infinity
  private palmWeight = 0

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
    measureInto(this.side, sample, this.raw)
    const palmGap = now - this.palmAt
    const palmDt = clamp(palmGap / 1000, 0.005, 0.2)
    const count = sample.points.length ? MEASURE_COUNT : 6
    // 各ボーンの方向差が小さい間だけ平滑化を強め、動き始めたら通常の応答に戻す
    let armCutoff = cutoff
    for (let i = 0; i < count; i++) {
      if (i === 0 || i === 3) {
        const delta = Math.hypot(
          this.raw[i]! - this.target[i]!,
          this.raw[i + 1]! - this.target[i + 1]!,
          this.raw[i + 2]! - this.target[i + 2]!
        )
        armCutoff = cutoff * (1 - 0.8 * clamp(smoothing) * clamp((0.1 - delta) / 0.07))
      }
      if (i >= 6 && palmGap > HOLD) this.filters[i]!.reset()
      this.target[i] = this.filters[i]!.filter(
        this.raw[i]!,
        i < 6 ? dt : palmDt,
        i < 6 ? armCutoff : cutoff,
        i < 6 ? 3 : 1.5
      )
    }

    if (!sample.points.length) return
    this.palmAt = now
    if (palmGap > HOLD) this.trusted = null
    setDiff(_fwd, sample.points, 0, 9)
    setDiff(_across, sample.points, 17, 5)
    const palm = palmRotation(this.side, _fwd, _across)
    if (!palm || (this.trusted && palm.angleTo(this.trusted) > FLIP && now - this.trustedAt < DOUBT)) return
    if (!this.trusted) this.targetPalm.copy(palm)
    this.trusted = palm
    this.trustedAt = now
    // 回転にも One Euro と同じ考え方を使う。残りの角度が大きいほど速く追う
    const left = this.targetPalm.angleTo(palm)
    const alpha = 1 / (1 + 1 / (2 * Math.PI * (cutoff + 0.5 * (left / palmDt)) * palmDt))
    this.targetPalm.slerp(palm, alpha)
  }

  step(dt: number, now: number): HandPose | null {
    const raised = now - this.seenAt < HOLD && this.seenAt - this.since >= CONFIRM
    this.raise = clamp(this.raise + (raised ? dt / RAISE : -dt / LOWER))
    if (this.raise === 0) {
      // 次に見えたとき、前の姿勢から動き出さないようにする
      this.palmWeight = 0
      this.hasValue = false
      return null
    }
    if (!this.hasValue) {
      for (let i = 0; i < MEASURE_COUNT; i++) this.value[i] = this.target[i]!
      this.palm.copy(this.targetPalm)
      this.hasValue = true
    }
    const ease = approach(dt, 0.05)
    const armEase = approach(dt, 0.032)
    this.palmWeight += ((now - this.palmAt < HOLD ? 1 : 0) - this.palmWeight) * approach(dt, 0.08)
    for (let i = 0; i < MEASURE_COUNT; i++) {
      this.value[i] = this.value[i]! + (this.target[i]! - this.value[i]!) * (i < 6 ? armEase : ease)
    }
    const left = this.palm.angleTo(this.targetPalm)
    if (left > 0) this.palm.rotateTowards(this.targetPalm, Math.min(left * ease, TURN * dt))
    return {
      weight: this.raise * this.raise * (3 - 2 * this.raise),
      upper: [this.value[0]!, this.value[1]!, this.value[2]!],
      lower: [this.value[3]!, this.value[4]!, this.value[5]!],
      palm: this.palm,
      palmWeight: this.palmWeight,
      curls: this.value.slice(6, 18),
      thumb: this.value[18]!
    }
  }
}
