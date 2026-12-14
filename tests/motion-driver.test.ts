import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mirrorFrame } from '../src/renderer/avatar/mirror.ts'
import { MotionDriver } from '../src/renderer/avatar/motion-driver.ts'
import { OneEuro } from '../src/renderer/avatar/smoothing.ts'
import { nextDue } from '../src/renderer/avatar/stage.ts'
import type { MotionFrame } from '../src/shared/motion.ts'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings.ts'

test('横を向いたときのまばたきは、奥側の潰れた目ではなくカメラ側の目を使う', () => {
  const driver = new MotionDriver()
  const neutral = { yaw: 0, pitch: 0, roll: 0, position: [0, 0, -40] as [number, number, number], shapes: {}, bodyRoll: 0, bodyYaw: 0 }
  const settings = mergeSettings(DEFAULT_SETTINGS, { tracking: { mirror: false, linkBlink: false }, smoothing: { face: 0 } })
  // 本人の左向き (yaw > 0.5) → 左目が奥側で誤閉じ (1.0)、右目がカメラ側で開いている (0.0)
  for (let i = 0; i < 40; i++) {
    const now = i * 33
    driver.onMotion(
      {
        face: { yaw: 0.7, pitch: 0, roll: 0, position: [0, 0, -40], shapes: { eyeBlinkLeft: 1, eyeBlinkRight: 0 } },
        body: null,
        leftHand: null,
        rightHand: null
      },
      neutral,
      settings,
      now
    )
    driver.step(1 / 30, settings, now)
  }
  const pose = driver.step(1 / 30, settings, 40 * 33)
  assert.ok(pose.blinkLeft < 0.05 && pose.blinkRight < 0.05, `${pose.blinkLeft}, ${pose.blinkRight}`)
})

test('ミラーは左右を入れ替え、2回かけると元に戻る', () => {
  const f: MotionFrame = {
    face: { yaw: 0.5, pitch: 0.1, roll: 0.2, position: [3, 4, -40], shapes: { eyeBlinkLeft: 0.9, eyeBlinkRight: 0, jawOpen: 0.1 } },
    body: { roll: 0.1, yaw: 0.2 },
    leftHand: { points: [[1, 2, 3]], upper: [1, 0, 0], lower: [0, 1, 0] },
    rightHand: null
  }
  const m = mirrorFrame(f)
  assert.equal(m.face!.yaw, -0.5)
  assert.equal(m.face!.shapes.eyeBlinkRight, 0.9)
  assert.equal(m.leftHand, null)
  assert.deepEqual(m.rightHand!.points, [[-1, 2, 3]])
  assert.deepEqual(mirrorFrame(m), f)
})

test('One Euro フィルタは揺れを抑え、目標に収束する', () => {
  const f = new OneEuro()
  let out = 0
  for (let i = 0; i < 60; i++) out = f.filter(i % 2 ? 0.01 : -0.01, 1 / 30, 1, 0.5)
  assert.ok(Math.abs(out) < 0.005)
  for (let i = 0; i < 120; i++) out = f.filter(1, 1 / 30, 1, 0.5)
  assert.ok(Math.abs(out - 1) < 0.01)
})

test('描画の上限は、最初のコマや処理落ちの直後も守り、平均が上限に揃う', () => {
  const drawn = (times: number[], fps: number) => {
    let due = 0
    return times.filter((now) => {
      if (now < due - 2) return false
      due = nextDue(due, now, 1000 / fps)
      return true
    })
  }
  const ticks = (hz: number, seconds = 10) => Array.from({ length: hz * seconds }, (_, i) => 1000 + (i * 1000) / hz)
  assert.deepEqual(drawn([0, 1, 2, 3, 4].map((i) => 1000 + i * 16.667), 30).length, 3)
  for (const [hz, fps] of [[60, 60], [60, 30], [144, 60], [144, 30], [240, 60]] as const) {
    assert.ok(Math.abs(drawn(ticks(hz), fps).length / 10 - fps) < 1, `${hz}Hz ${fps}fps`)
  }
  const stalled = drawn([1000, 1300, 1316.7, 1333.4], 30)
  assert.deepEqual(stalled, [1000, 1300, 1333.4])
})

function trackingSequence() {
  const driver = new MotionDriver()
  const settings = mergeSettings(DEFAULT_SETTINGS, { tracking: { mirror: false } })
  const neutral = { yaw: 0, pitch: 0, roll: 0, position: [0, 0, -40] as [number, number, number], shapes: {}, bodyRoll: 0, bodyYaw: 0 }
  const face = { ...neutral, shapes: { eyeLookOutLeft: 1, eyeLookInRight: 1, eyeLookUpLeft: 1, eyeLookUpRight: 1 } }
  let now = 0
  function tick(overrides: Partial<MotionFrame> = {}) {
    now += 33
    driver.onMotion({ face, body: { yaw: 0.6, roll: 0 }, leftHand: null, rightHand: null, ...overrides }, neutral, settings, now)
    return driver.step(0.033, settings, now)
  }
  for (let i = 0; i < 60; i++) tick()
  return { tick, face }
}

test('肩の短い検出漏れでは姿勢を保ち、長引くと正面に戻る', () => {
  const { tick } = trackingSequence()
  for (let i = 0; i < 4; i++) assert.ok(tick({ body: null }).bodyYaw > 0.29)
  for (let i = 0; i < 30; i++) tick({ body: null })
  assert.ok(tick({ body: null }).bodyYaw < 0.01)
})

test('まばたき中の誤った視線を無視し、開眼後に追従する', () => {
  const { tick, face } = trackingSequence()
  for (let i = 0; i < 5; i++) {
    const pose = tick({ face: { ...face, shapes: { eyeBlinkLeft: 1, eyeBlinkRight: 1, eyeLookDownLeft: 1 } } })
    assert.ok(pose.gazeYaw > 0.59 && pose.gazePitch < -0.39)
  }
  assert.ok(tick({ face: { ...face, shapes: {} } }).gazeYaw < 0.4)
})

test('顔を約200ms見失った後も再検出した最初のフレームから向きの変化に追従する', () => {
  const { tick, face } = trackingSequence()
  for (let i = 0; i < 6; i++) tick({ face: null })
  assert.ok(tick({ face: { ...face, yaw: 0.6 } }).yaw > 0.29)
})

test('静止中は呼吸や肩・顔位置の小さな検出誤差で上半身が揺れず、意図的な動きには追従する', () => {
  const { tick, face } = trackingSequence()
  for (let i = 0; i < 300; i++) {
    const noise = Math.sin(i * 0.06)
    const pose = tick({
      face: { ...face, position: [0.4 * noise, 0.35 * noise, -40 + noise] },
      body: { yaw: 0.03 * noise, roll: 0.012 * noise }
    })
    if (i >= 120) {
      for (const x of [pose.bodyPitch, pose.bodyRoll, pose.bodyYaw, pose.lift]) assert.ok(Math.abs(x) < 0.0001)
    }
  }
  const move = () => tick({ face: { ...face, position: [-6, 2, -32] }, body: { yaw: 0.5, roll: 0.1 } })
  for (let i = 0; i < 9; i++) move()
  const pose = move()
  assert.ok(pose.bodyPitch > 0.08 && pose.bodyRoll > 0.12 && pose.bodyYaw > 0.2 && pose.lift > 0.006)
})

test('カメラ待機中の呼吸は残す', () => {
  const driver = new MotionDriver()
  const pose = driver.step(0.9, DEFAULT_SETTINGS, 900)
  assert.ok(pose.bodyPitch > 0.007 && pose.lift > 0.001)
})

test('0.5秒周期の肩の欠落や推定位置の振動で胴体が往復しない', () => {
  const neutral = { yaw: 0, pitch: 0, roll: 0, position: [0, 0, -40] as [number, number, number], shapes: {}, bodyRoll: 0, bodyYaw: 0 }
  const span = (values: number[]) => (Math.max(...values) - Math.min(...values)) * 180 / Math.PI
  for (const fps of [15, 30]) {
    for (const dropout of [true, false]) {
      const driver = new MotionDriver()
      const yaw: number[] = []
      const pitch: number[] = []
      for (let i = 0; i < fps * 8; i++) {
        const t = i / fps
        const noise = Math.sin(4 * Math.PI * t)
        const body = dropout ? (t % 0.5 < 0.24 ? null : { yaw: 0.3, roll: 0 }) : { yaw: 0.11 + 0.05 * noise, roll: 0 }
        const frame: MotionFrame = {
          body, leftHand: null, rightHand: null,
          face: { ...neutral, position: [0, 0, dropout ? -40 : -37 + 1.2 * noise] }
        }
        driver.onMotion(frame, neutral, DEFAULT_SETTINGS, t * 1000)
        const pose = driver.step(1 / fps, DEFAULT_SETTINGS, t * 1000)
        if (t > 3) {
          yaw.push(pose.bodyYaw)
          pitch.push(pose.bodyPitch)
        }
      }
      assert.ok(span(yaw) < (dropout ? 0.05 : 0.8))
      assert.ok(span(pitch) < 0.6)
      if (dropout) assert.ok(yaw.every((angle) => Math.abs(angle) > 0.14))
    }
  }
})
