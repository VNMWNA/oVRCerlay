import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allows, EVENTS, INVOKE, SEND } from '../src/shared/channels.ts'

test('カメラの映像と確認画面に関わる操作は、決まった画面だけができる', () => {
  assert.ok(allows(INVOKE, 'calibration:open', 'control'))
  for (const role of ['overlay', 'tracker', 'calibration', undefined]) assert.equal(allows(INVOKE, 'calibration:open', role), false)
  assert.ok(allows(SEND, 'calibration:relay', 'calibration'))
  for (const role of ['overlay', 'control', 'tracker', undefined]) assert.equal(allows(SEND, 'calibration:relay', role), false)
  assert.equal(allows(SEND, 'tracker:motion', 'overlay'), false)
  assert.equal(allows(EVENTS, 'preview', 'overlay'), false)
  assert.equal(allows(INVOKE, 'toString', 'control'), false)
})

test('iPhone と OBS の設定に関わる操作は、操作パネルだけができる', () => {
  for (const ch of ['iphone:regeneratePin', 'obs:regenerateToken', 'obs:copyUrl', 'obs:setup'] as const) {
    assert.equal(allows(INVOKE, ch, 'control'), true, ch)
    for (const role of ['overlay', 'tracker', 'calibration', undefined]) {
      assert.equal(allows(INVOKE, ch, role), false, `${ch}:${role}`)
    }
  }
})
