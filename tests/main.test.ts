import assert from 'node:assert/strict'
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseAvatarStatus, parseDevices, parseMic, parseMotion, parsePreview, parseTrackerStatus } from '../src/main/validate.ts'
import { readVrm, vrmPathError } from '../src/main/vrm.ts'
import { allows, EVENTS, INVOKE, SEND } from '../src/shared/channels.ts'

test('VRM はこの PC のドライブにあるものだけを開く', () => {
  for (const ok of ['C:\\a\\b.vrm', 'd:/a/B.VRM']) assert.equal(vrmPathError(ok, 'win32'), '')
  const bad = [
    '', 'a.vrm', '\\a.vrm', 'C:a.vrm', 'C:\\a.txt', '\\\\server\\share\\a.vrm', '//server/share/a.vrm', '\\/server/share/a.vrm',
    '\\\\?\\UNC\\server\\share\\a.vrm', '\\\\?\\C:\\a.vrm', '\\\\.\\pipe\\a.vrm', 'file://server/a.vrm'
  ]
  for (const path of bad) assert.notEqual(vrmPathError(path, 'win32'), '', path)
  assert.equal(vrmPathError('/home/a.vrm', 'linux'), '')
  assert.notEqual(vrmPathError('//server/a.vrm', 'linux'), '')
})

test('VRM の読み込みは、中身と大きさを確かめる', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ovrcerlay-test-'))
  try {
    const path = join(dir, 'a.vrm')
    await writeFile(path, 'glTF1234')
    assert.equal(Buffer.from(await readVrm(path)).toString(), 'glTF1234')
    await writeFile(path, 'zip')
    await assert.rejects(readVrm(path), /壊れています/)
    await truncate(path, 513 * 1024 * 1024)
    await assert.rejects(readVrm(path), /大きすぎます/)
    await assert.rejects(readVrm(join(dir, 'none.vrm')), /読み込めません/)
    await assert.rejects(readVrm('\\\\server\\share\\a.vrm'), /ネットワーク/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('カメラの映像と確認画面に関わる操作は、決まった画面だけができる', () => {
  assert.ok(allows(INVOKE, 'calibration:open', 'control'))
  for (const role of ['overlay', 'tracker', 'calibration', undefined]) assert.equal(allows(INVOKE, 'calibration:open', role), false)
  assert.ok(allows(SEND, 'calibration:relay', 'calibration'))
  for (const role of ['overlay', 'control', 'tracker', undefined]) assert.equal(allows(SEND, 'calibration:relay', role), false)
  assert.equal(allows(SEND, 'tracker:motion', 'overlay'), false)
  assert.equal(allows(EVENTS, 'preview', 'overlay'), false)
  assert.equal(allows(INVOKE, 'toString', 'control'), false)
})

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
