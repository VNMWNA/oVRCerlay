import { clamp } from '../../shared/math.ts'
import type { MicFrame, MotionFrame } from '../../shared/motion.ts'
import { applyNeutral, type Neutral } from '../../shared/neutral.ts'
import type { RenderSettings } from '../../shared/render-settings.ts'
import type { Pose } from './avatar.ts'
import { blinkAmount, mixVowels, SILENT, VOWELS, vowelsFromCamera, vowelsFromMic, type Vowels } from './face-shapes.ts'
import { HandFilter } from './hand-filter.ts'
import { mirrorFrame } from './mirror.ts'
import { approach, cutoffFor, OneEuro } from './smoothing.ts'

const HEAD = ['yaw', 'pitch', 'roll', 'leanX', 'leanZ', 'lift'] as const
const BODY = ['bodyYaw', 'bodyRoll'] as const
const FACE = [
  'gazeYaw', 'gazePitch', 'blinkLeft', 'blinkRight', 'browInner', 'browOuterLeft', 'browOuterRight', 'browDownLeft',
  'browDownRight'
] as const
type Channel = (typeof HEAD)[number] | (typeof BODY)[number] | (typeof FACE)[number]
const CHANNELS: Channel[] = [...HEAD, ...BODY, ...FACE]

// 基準姿勢付近で胴体に伝わる揺れの許容幅。角度はラジアン、上下移動はメートル。
const TORSO_NOISE: Partial<Record<Channel, number>> = {
  bodyYaw: 0.02, bodyRoll: 0.01, leanX: 0.009, leanZ: 0.015, lift: 0.002
}

const zeros = () => Object.fromEntries(CHANNELS.map((c) => [c, 0])) as Record<Channel, number>

/**
 * 認識結果 (約 30fps) を受け取り、描画フレームごとの姿勢に補間する。
 * 顔を見失ったとき・カメラ OFF のときは、呼吸と自動まばたきだけの待機動作へ滑らかに移る。
 */
export class MotionDriver {
  private readonly filters = Object.fromEntries(CHANNELS.map((c) => [c, new OneEuro()])) as Record<Channel, OneEuro>
  private readonly target = zeros()
  private readonly value = zeros()
  private readonly hands = { left: new HandFilter('left'), right: new HandFilter('right') }
  private cameraVowels: Vowels = SILENT
  private vowels: Vowels = { ...SILENT }
  private mic: MicFrame | null = null
  private micAt = -Infinity
  private shouldersSeenAt = -Infinity
  private bodyAt = -Infinity
  private gazeAt = -Infinity
  private faceAt = -Infinity
  private presence = 0
  private time = 0
  private nextBlink = 2

  onMic(frame: MicFrame, now: number) {
    this.mic = frame.active ? frame : null
    this.micAt = now
  }

  onMotion(raw: MotionFrame, neutral: Neutral | null, settings: RenderSettings, now: number) {
    const { tracking, sensitivity: s, smoothing } = settings
    const relative = neutral ? applyNeutral(raw, neutral) : raw
    const frame = tracking.mirror ? mirrorFrame(relative) : relative
    this.hands.left.onSample(frame.leftHand, smoothing.hands, now)
    this.hands.right.onSample(frame.rightHand, smoothing.hands, now)

    const setter = (last: number) => (channel: Channel, value: number, smooth: number, beta: number) => {
      if (now - last > 500) this.filters[channel].reset()
      const dt = clamp((now - last) / 1000, 0.005, 0.2)
      const filtered = this.filters[channel].filter(value, dt, cutoffFor(smooth), beta)
      const margin = (TORSO_NOISE[channel] ?? 0) * clamp(smoothing.body / 0.6)
      if (!margin) {
        this.target[channel] = filtered
        return
      }
      // 基準姿勢からの距離で倍率を上げると境界付近の揺れも増幅する。
      // 現在の出力との差で応答速度を変え、傾いたまま静止した場合も微動を抑える。
      const offset = margin * clamp((4 - Math.abs(filtered) / margin) / 3)
      const goal = Math.sign(filtered) * Math.max(0, Math.abs(filtered) - offset)
      const delta = goal - this.target[channel]
      const motion = clamp((Math.abs(delta) / margin - 1.25) / 2)
      const follow = now - last > 500 ? 1 : approach(dt, 0.25 / (1 + 24 * motion))
      this.target[channel] += delta * follow
    }
    // 肩の瞬間的な検出漏れは保持し、長引いたら正面へ戻す
    if (frame.body) this.shouldersSeenAt = now
    if (frame.body || now - this.shouldersSeenAt >= 350) {
      const setBody = setter(this.bodyAt)
      const body = frame.body ?? { yaw: 0, roll: 0 }
      setBody('bodyYaw', clamp(body.yaw * 0.5 * s.body, -0.5, 0.5), smoothing.body, 1)
      setBody('bodyRoll', clamp(body.roll * 0.6 * s.body, -0.4, 0.4), smoothing.body, 1)
      this.bodyAt = now
    }
    // 基準姿勢が決まるまでは頭を動かさない (カメラの設置角度がそのまま出てしまうため)
    if (!frame.face || !neutral) return
    const set = setter(this.faceAt)
    this.faceAt = now

    const { yaw, pitch, roll, position, shapes } = frame.face
    set('yaw', clamp(yaw * s.yaw, -1.1, 1.1), smoothing.head, 3)
    set('pitch', clamp(pitch * s.pitch, -0.7, 0.7), smoothing.head, 3)
    set('roll', clamp(roll * s.roll, -0.6, 0.6), smoothing.head, 3)
    set('leanX', clamp((-position[0] / 60) * s.position, -0.35, 0.35), smoothing.head, 2)
    set('leanZ', clamp((position[2] / 80) * s.position, -0.2, 0.4), smoothing.head, 2)
    set('lift', clamp(position[1] * 0.004 * s.position, -0.06, 0.04), smoothing.head, 10)

    const v = (name: string) => shapes[name] ?? 0
    let left = blinkAmount(v('eyeBlinkLeft'), s.blink)
    let right = blinkAmount(v('eyeBlinkRight'), s.blink)
    // 閉じた目と横顔の奥側の目は視線推定から徐々に外す
    const lw = clamp((0.8 - left) / 0.4) * clamp((0.5 - yaw) / 0.2)
    const rw = clamp((0.8 - right) / 0.4) * clamp((0.5 + yaw) / 0.2)
    // 横を向くと奥側の目の認識が崩れるため、カメラ側に見えている目を採用する。正面付近で差が小さいときも揃える
    if (Math.abs(yaw) > 0.5) left = right = yaw > 0 ? right : left
    else if (tracking.linkBlink || Math.abs(left - right) < 0.35) left = right = (left + right) / 2
    set('blinkLeft', left, smoothing.face, 4)
    set('blinkRight', right, smoothing.face, 4)

    const brow = (name: string, gain: number) => clamp(v(name) * gain * s.brow)
    set('browInner', brow('browInnerUp', 1.5), smoothing.face, 1)
    set('browOuterLeft', brow('browOuterUpLeft', 1.5), smoothing.face, 1)
    set('browOuterRight', brow('browOuterUpRight', 1.5), smoothing.face, 1)
    set('browDownLeft', brow('browDownLeft', 1.8), smoothing.face, 1)
    set('browDownRight', brow('browDownRight', 1.8), smoothing.face, 1)

    if (lw + rw > 0.1) {
      const average = (l: number, r: number) => (l * lw + r * rw) / (lw + rw)
      const toLeft = average(v('eyeLookOutLeft') - v('eyeLookInLeft'), v('eyeLookInRight') - v('eyeLookOutRight'))
      const down = average(v('eyeLookDownLeft') - v('eyeLookUpLeft'), v('eyeLookDownRight') - v('eyeLookUpRight'))
      const setGaze = setter(this.gazeAt)
      setGaze('gazeYaw', clamp(toLeft * 0.6 * s.gaze, -0.6, 0.6), smoothing.face, 1)
      setGaze('gazePitch', clamp(down * 0.4 * s.gaze, -0.4, 0.4), smoothing.face, 1)
      this.gazeAt = now
    } else if (now - this.gazeAt > 500) {
      this.target.gazeYaw = this.target.gazePitch = 0
    }

    this.cameraVowels = vowelsFromCamera(v, s.mouth)
  }

  step(dt: number, settings: RenderSettings, now: number): Pose {
    this.time += dt
    const hasFace = now - this.faceAt < 400
    this.presence += ((hasFace ? 1 : 0) - this.presence) * approach(dt, 0.25)
    const k = this.presence
    const idle = 1 - k
    const t = this.time

    const ease = approach(dt, 0.035)
    for (const c of CHANNELS) this.value[c] += (this.target[c] - this.value[c]) * ease
    const v = this.value

    const micOn = this.mic && now - this.micAt < 300
    const goal = mixVowels(settings.lipsync.mode, hasFace ? this.cameraVowels : null, micOn ? vowelsFromMic(this.mic!) : null)
    for (const key of VOWELS) {
      // 開くときは速く、閉じるときは少し遅く
      this.vowels[key] += (goal[key] - this.vowels[key]) * approach(dt, goal[key] > this.vowels[key] ? 0.03 : 0.06)
    }

    if (t > this.nextBlink + 0.2) this.nextBlink = t + 1.5 + Math.random() * 4
    const autoBlink = Math.max(0, 1 - Math.abs(t - this.nextBlink - 0.08) / 0.08) * idle
    const breath = Math.sin(t * 1.7) * idle

    return {
      yaw: v.yaw * k + Math.sin(t * 0.43) * 0.05 * idle,
      pitch: v.pitch * k + Math.sin(t * 0.61) * 0.025 * idle,
      roll: v.roll * k + Math.sin(t * 0.37) * 0.025 * idle,
      bodyYaw: v.bodyYaw * k,
      bodyPitch: v.leanZ * k + breath * 0.008,
      bodyRoll: (v.leanX + v.bodyRoll) * k + Math.sin(t * 0.31) * 0.012 * idle,
      lift: v.lift * k + breath * 0.0015,
      gazeYaw: v.gazeYaw * k,
      gazePitch: v.gazePitch * k,
      blinkLeft: Math.max(v.blinkLeft * k, autoBlink),
      blinkRight: Math.max(v.blinkRight * k, autoBlink),
      browInner: v.browInner * k,
      browOuterLeft: v.browOuterLeft * k,
      browOuterRight: v.browOuterRight * k,
      browDownLeft: v.browDownLeft * k,
      browDownRight: v.browDownRight * k,
      vowels: this.vowels,
      leftHand: this.hands.left.step(dt, now),
      rightHand: this.hands.right.step(dt, now)
    }
  }
}
