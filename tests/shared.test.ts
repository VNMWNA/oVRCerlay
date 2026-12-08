import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { MotionDriver } from '../src/renderer/overlay/motion-driver.ts'
import {
  applyNeutral, averageNeutral, blinkAmount, decomposeFaceMatrix, isNeutral, micLevel, mirrorFrame, mixVowels, nextDue, OneEuro, SILENT, VOWELS,
  vowelsFromCamera, vowelsFromMic
} from '../src/shared/motion.ts'
import { DEFAULT_SETTINGS, mergeSettings, normalizeShortcut, scaleOverlay, shortcutLabel } from '../src/shared/settings.ts'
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

test('ショートカットは表記を揃え、文字入力を奪う組み合わせは受け付けない', () => {
  assert.equal(normalizeShortcut('alt+CTRL+l'), 'Control+Alt+L')
  assert.equal(normalizeShortcut('Control+Alt+Shift+pageup'), 'Control+Alt+Shift+PageUp')
  assert.equal(normalizeShortcut('cmd+shift+k'), 'Shift+Command+K')
  assert.equal(normalizeShortcut('option+cmd+l'), 'Alt+Command+L')
  for (const ok of ['', 'F1', 'F12', 'Shift+F5', 'Alt+num3', 'Control+Space', 'Shift+Command+L']) assert.equal(normalizeShortcut(ok), ok)
  for (const bad of ['A', 'Space', 'Shift+A', 'Command+A', 'Command+Q', 'F0', 'F13', 'Control', 'Control+', 'Control+Control+A', 'Super+Alt+L', 'constructor+Alt+L', 'Control+Delete']) {
    assert.equal(normalizeShortcut(bad), null, bad)
  }
  const s = mergeSettings(DEFAULT_SETTINGS, { shortcuts: { toggleLock: 'A', toggleVisible: 'ctrl+alt+y', toggleProp: '' } })
  assert.deepEqual([s.shortcuts.toggleLock, s.shortcuts.toggleVisible, s.shortcuts.toggleProp], ['Control+Alt+L', 'Control+Alt+Y', ''])
  for (const key of Object.values(DEFAULT_SETTINGS.shortcuts)) assert.equal(normalizeShortcut(key), key)
  assert.equal(shortcutLabel('Control+Alt+L', false), 'Ctrl + Alt + L')
  assert.equal(shortcutLabel('Alt+Shift+Command+L', true), 'Option + Shift + Cmd + L')
  assert.equal(shortcutLabel('', false), '')
})

test('拡大・縮小は、上限と下限でも縦横比を保つ', () => {
  for (const factor of [0.0001, 0.5, 1, 3, 1000]) {
    const { width, height } = scaleOverlay({ width: 420, height: 560 }, factor)
    near(width / height, 0.75)
    assert.ok(width >= 120 - 1e-9 && height >= 160 - 1e-9 && width <= 3840 + 1e-9 && height <= 3840 + 1e-9)
  }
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
  for (const shapes of [[0.5], { jawOpen: -100 }, { jawOpen: 2 }, null]) assert.equal(isNeutral({ ...n, shapes }), false)
  near(applyNeutral(frame(0, 0), { ...n, shapes: { jawOpen: -100 } }).face!.shapes.jawOpen!, 0.1)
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

test('顔の行列分解は非一様スケールやジンバルロック近傍でも回転を復元する', () => {
  for (const [y, p, r] of [[0.5, -0.3, 0.2], [0.4, Math.PI / 2, 0.3], [-0.7, -Math.PI / 2, 0.2]] as const) {
    const q = new Quaternion().setFromEuler(new Euler(p, y, r, 'YXZ'))
    const m = new Matrix4().compose(new Vector3(5, -3, -45), q, new Vector3(1.03, 0.98, 1.01))
    const d = decomposeFaceMatrix(m.elements)
    const q2 = new Quaternion().setFromEuler(new Euler(d.pitch, d.yaw, d.roll, 'YXZ'))
    assert.ok(q.angleTo(q2) < 1e-5)
    assert.deepEqual(d.position, [5, -3, -45])
  }
})

test('カメラが傾いて設置されていても、基準姿勢の相対 3D 変換で他軸への漏れが出ない', () => {
  const qCam = new Quaternion().setFromEuler(new Euler(-0.52, 0.35, 0.17, 'YXZ'))
  const neutralEuler = new Euler().setFromQuaternion(qCam, 'YXZ')
  const p0 = new Vector3(2, -5, -40)
  const neutral = {
    yaw: neutralEuler.y,
    pitch: neutralEuler.x,
    roll: neutralEuler.z,
    position: [p0.x, p0.y, p0.z] as [number, number, number],
    shapes: {},
    bodyRoll: 0,
    bodyYaw: 0
  }
  const qPureYaw = new Quaternion().setFromEuler(new Euler(0, 0.45, 0, 'YXZ'))
  const totalEuler = new Euler().setFromQuaternion(qCam.clone().multiply(qPureYaw), 'YXZ')
  const pForward = p0.clone().add(new Vector3(0, 0, 10).applyQuaternion(qCam))
  const rel = applyNeutral(
    {
      face: { yaw: totalEuler.y, pitch: totalEuler.x, roll: totalEuler.z, position: [pForward.x, pForward.y, pForward.z], shapes: {} },
      body: null,
      leftHand: null,
      rightHand: null
    },
    neutral
  )
  near(rel.face!.yaw, 0.45)
  near(rel.face!.pitch, 0)
  near(rel.face!.roll, 0)
  near(rel.face!.position[0], 0)
  near(rel.face!.position[1], 0)
  near(rel.face!.position[2], 10)
})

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
