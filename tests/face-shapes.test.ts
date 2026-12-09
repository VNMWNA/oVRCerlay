import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blinkAmount, mixVowels, SILENT, VOWELS, vowelsFromCamera, vowelsFromMic } from '../src/renderer/avatar/face-shapes.ts'
import { micLevel } from '../src/renderer/tracker/mic.ts'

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
