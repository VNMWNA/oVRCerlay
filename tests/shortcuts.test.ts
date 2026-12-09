import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings.ts'
import { normalizeShortcut, shortcutLabel } from '../src/shared/shortcuts.ts'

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
