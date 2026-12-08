import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyNeutral, averageNeutral, blinkAmount, decomposeFaceMatrix, isNeutral, micLevel, mirrorFrame, mixVowels, OneEuro, SILENT, VOWELS,
  vowelsFromCamera, vowelsFromMic
} from '../src/shared/motion.ts'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings.ts'
import type { MotionFrame } from '../src/shared/types.ts'

const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`)

/** R = Ry * Rx * Rz を列優先で作る */
function matrix(yaw: number, pitch: number, roll: number, p = [1, 2, -40]) {
  const [cy, sy, cx, sx, cz, sz] = [yaw, pitch, roll].flatMap((a) => [Math.cos(a), Math.sin(a)]) as number[]
  return [
    cy! * cz! + sy! * sx! * sz!, cx! * sz!, -sy! * cz! + cy! * sx! * sz!, 0,
    -cy! * sz! + sy! * sx! * cz!, cx! * cz!, sy! * sz! + cy! * sx! * cz!, 0,
    sy! * cx!, -sx!, cy! * cx!, 0,
    ...p, 1
  ]
}

const frame = (yaw: number, blinkLeft: number): MotionFrame => ({
  face: { yaw, pitch: 0.1, roll: 0.2, position: [3, 4, -40], shapes: { eyeBlinkLeft: blinkLeft, eyeBlinkRight: 0, jawOpen: 0.1 } },
  body: { roll: 0.1, yaw: 0.2 },
  leftHand: { points: [[1, 2, 3]], upper: [1, 0, 0], lower: [0, 1, 0] },
  rightHand: null
})

test('壊れた設定・未知のキーは無視し、数値は範囲に収める', () => {
  const s = mergeSettings(DEFAULT_SETTINGS, {
    vrmPath: 5, unknown: 1, overlay: { width: 99999, x: 'a', y: -200.4, locked: 'yes' },
    performance: { fps: 45 }, sensitivity: { yaw: NaN, pitch: -3 }, lipsync: null
  })
  assert.equal(s.vrmPath, '')
  assert.equal('unknown' in s, false)
  assert.deepEqual([s.overlay.width, s.overlay.x, s.overlay.y, s.overlay.locked], [3840, null, -200, false])
  assert.equal(s.performance.fps, 60)
  assert.deepEqual([s.sensitivity.yaw, s.sensitivity.pitch], [1, 0])
  assert.deepEqual(s.lipsync, DEFAULT_SETTINGS.lipsync)
  assert.deepEqual(mergeSettings(DEFAULT_SETTINGS, 'broken'), DEFAULT_SETTINGS)
  assert.equal(mergeSettings(DEFAULT_SETTINGS, { avatar: { prop: false } }).avatar.prop, false)
  assert.equal(mergeSettings(DEFAULT_SETTINGS, { avatar: { prop: 'no' } }).avatar.prop, true)
})

test('プライバシー: カメラとマイクは初期状態で OFF', () => {
  assert.equal(DEFAULT_SETTINGS.tracking.cameraEnabled, false)
  assert.equal(DEFAULT_SETTINGS.lipsync.micEnabled, false)
  assert.equal(DEFAULT_SETTINGS.tracking.hands, false)
})

test('顔の行列から角度と位置を復元する', () => {
  const r = decomposeFaceMatrix(matrix(0.5, -0.3, 0.2))
  near(r.yaw, 0.5); near(r.pitch, -0.3); near(r.roll, 0.2)
  assert.deepEqual(r.position, [1, 2, -40])
})

test('ミラーは左右を入れ替え、2回かけると元に戻る', () => {
  const f = frame(0.5, 0.9)
  const m = mirrorFrame(f)
  assert.equal(m.face!.yaw, -0.5)
  assert.equal(m.face!.shapes.eyeBlinkRight, 0.9)
  assert.equal(m.leftHand, null)
  assert.deepEqual(m.rightHand!.points, [[-1, 2, 3]])
  assert.deepEqual(mirrorFrame(m), f)
})

test('基準姿勢は平均、まばたきの混入は無視、顔が足りなければ null', () => {
  const n = averageNeutral([0.1, 0.1, 0.1, 0.2, 0.2, 0.2].map((y, i) => frame(y, i === 2 ? 1 : 0.1)))!
  near(n.yaw, 0.15)
  near(n.shapes.eyeBlinkLeft!, 0.1)
  assert.equal(averageNeutral([frame(0, 0)]), null)
  assert.ok(isNeutral(JSON.parse(JSON.stringify(n))))
  assert.equal(isNeutral({ yaw: 1 }), false)
  const d = applyNeutral(frame(0.15, 0.1), n)
  near(d.face!.yaw, 0)
  near(d.face!.position[2], 0)
  near(d.body!.yaw, 0)
  near(d.face!.shapes.eyeBlinkLeft!, 0)
})

test('口形状は合計 1 以下で、無表情なら 0', () => {
  assert.deepEqual(vowelsFromCamera(() => 0, 1), SILENT)
  for (const v of [vowelsFromCamera(() => 1, 3), vowelsFromMic({ active: true, level: 1, brightness: 0.5 })]) {
    assert.ok(VOWELS.reduce((s, k) => s + v[k], 0) <= 1 + 1e-9)
  }
  const open = vowelsFromCamera((n) => (n === 'jawOpen' ? 0.6 : 0), 1)
  assert.ok(open.aa > 0.9)
})

test('リップシンクのモード切替', () => {
  const cam = { ...SILENT, aa: 0.3 }
  const mic = { ...SILENT, oh: 0.6 }
  assert.equal(mixVowels('camera', cam, mic), cam)
  assert.equal(mixVowels('camera', null, mic), mic)
  assert.equal(mixVowels('mic', cam, mic), mic)
  assert.equal(mixVowels('mic', cam, null), cam)
  assert.deepEqual(mixVowels('both', cam, mic), { ...SILENT, aa: 0.3, oh: 0.6 })
  assert.equal(mixVowels('both', null, null), SILENT)
})

test('まばたきとマイク音量の範囲', () => {
  assert.equal(blinkAmount(0.05, 1), 0)
  assert.equal(blinkAmount(0.6, 1), 1)
  assert.equal(micLevel(0, -50, 1), 0)
  assert.equal(micLevel(1, -50, 1), 1)
})

test('One Euro フィルタは揺れを抑え、目標に収束する', () => {
  const f = new OneEuro()
  let out = 0
  for (let i = 0; i < 60; i++) out = f.filter(i % 2 ? 0.01 : -0.01, 1 / 30, 1, 0.5)
  assert.ok(Math.abs(out) < 0.005)
  for (let i = 0; i < 120; i++) out = f.filter(1, 1 / 30, 1, 0.5)
  near(out, 1, 0.01)
})
