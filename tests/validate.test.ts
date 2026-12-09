import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAvatarStatus, parseDevices, parseMic, parseMotion, parsePreview, parseTrackerStatus } from '../src/main/validate.ts'

test('壊れた認識結果は、認識できなかったものとして扱う', () => {
  const face = { yaw: 0, pitch: 0, roll: 0, position: [0, 0, 0], shapes: { jawOpen: 0.5 } }
  const hand = { points: Array.from({ length: 21 }, () => [0, 0, 0]), upper: [0, 1, 0], lower: [0, 1, 0] }
  const good = { face, body: { roll: 0, yaw: 0 }, leftHand: hand, rightHand: null }
  assert.deepEqual(parseMotion(good), good)
  const broken = parseMotion({ face: { ...face, yaw: NaN }, body: { roll: 0 }, leftHand: { ...hand, points: [[0, 0, 0]] }, rightHand: 5 })
  assert.deepEqual(broken, { face: null, body: null, leftHand: null, rightHand: null })
  assert.equal(parseMotion({ ...good, face: { ...face, shapes: { a: Infinity } } })!.face, null)
  assert.equal(parseMotion(null), null)
  assert.equal(parseMic({ active: true, level: 0.5, brightness: NaN }), null)
  assert.deepEqual(parsePreview({ face: [[0, 1], ['a', 1], [1]], pose: 'x' }), { face: [[0, 1]], pose: [] })
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  assert.deepEqual(parsePreview({ face: [], pose: [], image: jpeg }), { face: [], pose: [], image: jpeg })
  assert.deepEqual(parsePreview({ face: [], pose: [], image: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }), { face: [], pose: [] })
  assert.deepEqual(parsePreview({ face: [], pose: [], image: new Uint8Array(600 * 1024).fill(0xff) }), { face: [], pose: [] })
})

test('画面から届く状態は、形と長さを揃える', () => {
  assert.equal(parseTrackerStatus({ camera: 'broken', mic: 'on' }), null)
  assert.equal(parseTrackerStatus({ camera: 'on', mic: 'off', fps: NaN, cameraError: 'x'.repeat(9999) })!.cameraError.length, 300)
  assert.equal(parseAvatarStatus({ state: 'unknown' }), null)
  const avatar = parseAvatarStatus({ state: 'ready', loadId: 3, name: 5, expressions: ['a', 1, 'x'.repeat(201)] })!
  assert.deepEqual([avatar.loadId, avatar.name, avatar.expressions], [3, '', ['a']])
  assert.deepEqual(parseDevices({ cameras: [{ id: 'a', label: 'b' }, { label: 'c' }, null] }), { cameras: [{ id: 'a', label: 'b' }], mics: [] })
})
