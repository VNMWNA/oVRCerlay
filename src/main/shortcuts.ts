import { globalShortcut } from 'electron'
import { SHORTCUT_ACTIONS } from '../shared/shortcuts.ts'
import { runAction } from './actions.ts'
import { runtime, store } from './app-state.ts'
import { updateApplicationMenu } from './menu.ts'
import { isMac } from './platform.ts'
import { onSettingsChange } from './settings/patch.ts'

let suspended = false

function registerShortcuts() {
  globalShortcut.unregisterAll()
  const used = new Set<string>()
  runtime.failedShortcuts = SHORTCUT_ACTIONS.filter((action) => {
    const key = store.settings.shortcuts[action]
    if (!key) return false
    if (used.has(key)) return true
    // Mac の設定を持ってきた場合など。Windows では Windows キーとして登録されてしまう
    if (!isMac && key.includes('Command')) return true
    used.add(key)
    try {
      return !globalShortcut.register(key, () => runAction(action))
    } catch {
      return true
    }
  })
}

/** 操作パネルでキーの入力を待つ間は、登録済みの組み合わせも入力できるように止める */
export function suspendShortcuts(value: boolean) {
  suspended = value
  if (suspended) globalShortcut.unregisterAll()
  else registerShortcuts()
  updateApplicationMenu(suspended)
}

/** 操作パネルが閉じたとき。入力待ちのまま閉じられても、止めたままにしない */
export function restoreShortcuts() {
  if (suspended) suspendShortcuts(false)
  else registerShortcuts()
}

export function installShortcuts() {
  onSettingsChange((before, next) => {
    if (SHORTCUT_ACTIONS.some((k) => before.shortcuts[k] !== next.shortcuts[k])) registerShortcuts()
  })
  registerShortcuts()
}
