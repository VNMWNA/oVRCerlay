import assert from 'node:assert/strict'
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readVrm, vrmPathError } from '../src/main/avatar/vrm-file.ts'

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
