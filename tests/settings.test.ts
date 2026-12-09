import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_SETTINGS, mergeScreenPatch, mergeSettings, rangeOf, scaleOverlay } from '../src/shared/settings.ts'

const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`)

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

test('iPhone / OBS の設定は安全な範囲に丸める', () => {
  const merged = mergeSettings(DEFAULT_SETTINGS, {
    tracking: { source: 'iphone', iphonePort: 99999, iphonePin: '123456' },
    obs: { enabled: true, port: 80, token: '0123456789abcdef01234567', width: 9999, height: 10, hideDesktopOverlay: true, wsPort: 4455 }
  })
  assert.equal(merged.tracking.source, 'iphone')
  assert.equal(merged.tracking.iphonePort, 65535)
  assert.equal(merged.tracking.iphonePin, '123456')
  assert.equal(merged.obs.enabled, true)
  assert.equal(merged.obs.port, 1024)
  assert.equal(merged.obs.width, 3840)
  assert.equal(merged.obs.height, 160)
  assert.equal(merged.obs.token, '0123456789abcdef01234567')

  const rejected = mergeSettings(merged, {
    tracking: { source: 'unknown', iphonePin: '12ab' },
    obs: { token: 'short' }
  })
  assert.equal(rejected.tracking.source, 'iphone')
  assert.equal(rejected.tracking.iphonePin, '123456')
  assert.equal(rejected.obs.token, '0123456789abcdef01234567')
})

test('読み込むファイルとペアリング用シークレットは、画面からは変えられない', () => {
  const patch = { vrmPath: 'C:/other.vrm', tracking: { iphonePin: '123456', hands: true }, obs: { token: '0123456789abcdef', width: 800 } }
  const s = mergeScreenPatch(DEFAULT_SETTINGS, patch)
  assert.deepEqual([s.vrmPath, s.tracking.iphonePin, s.obs.token], ['', '', ''])
  assert.deepEqual([s.tracking.hands, s.obs.width], [true, 800])
  const trusted = mergeSettings(DEFAULT_SETTINGS, patch)
  assert.deepEqual([trusted.vrmPath, trusted.tracking.iphonePin, trusted.obs.token], ['C:/other.vrm', '123456', '0123456789abcdef'])
})

test('つまみの端まで動かした値は、そのまま保存できる', () => {
  for (const path of ['view.height', 'view.distance', 'lipsync.gate', 'obs.height'] as const) {
    const [section, key] = path.split('.') as ['view', 'height']
    const { min, max } = rangeOf(path)
    assert.ok(min < max)
    for (const value of [min, max]) assert.equal(mergeScreenPatch(DEFAULT_SETTINGS, { [section]: { [key]: value } })[section][key], value)
    assert.equal(mergeScreenPatch(DEFAULT_SETTINGS, { [section]: { [key]: max + 1 } })[section][key], max)
  }
})

test('初期値は、どれも設定として受け付けられる', () => {
  assert.deepEqual(mergeSettings(DEFAULT_SETTINGS, structuredClone(DEFAULT_SETTINGS)), DEFAULT_SETTINGS)
})

test('拡大・縮小は、上限と下限でも縦横比を保つ', () => {
  for (const factor of [0.0001, 0.5, 1, 3, 1000]) {
    const { width, height } = scaleOverlay({ width: 420, height: 560 }, factor)
    near(width / height, 0.75)
    assert.ok(width >= 120 - 1e-9 && height >= 160 - 1e-9 && width <= 3840 + 1e-9 && height <= 3840 + 1e-9)
  }
})

test('プライバシー: カメラとマイクは初期状態で OFF', () => {
  assert.equal(DEFAULT_SETTINGS.tracking.cameraEnabled, false)
  assert.equal(DEFAULT_SETTINGS.lipsync.micEnabled, false)
  assert.equal(DEFAULT_SETTINGS.tracking.hands, false)
})

test('Webカメラと iPhone の ON/OFF は別に持ち、どちらも初期値は OFF', () => {
  assert.equal(DEFAULT_SETTINGS.tracking.iphoneEnabled, false)
  const iphoneOn = mergeSettings(DEFAULT_SETTINGS, { tracking: { source: 'iphone', iphoneEnabled: true } })
  const switched = mergeSettings(iphoneOn, { tracking: { source: 'camera' } })
  assert.equal(switched.tracking.cameraEnabled, false)
})
