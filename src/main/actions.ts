// ショートカット・トレイ・操作パネルから共通で呼ぶ操作
import type { PlainAction, ShortcutAction } from '../shared/shortcuts.ts'
import { runtime, store, sync } from './app-state.ts'
import { patchSettings } from './settings/patch.ts'
import { startNeutral } from './tracking/neutral.ts'

export const toggleLock = () => patchSettings({ overlay: { locked: !store.settings.overlay.locked } })
export const toggleVisible = () => patchSettings({ overlay: { visible: !store.settings.overlay.visible } })
const toggleProp = () => patchSettings({ avatar: { prop: !store.settings.avatar.prop } })

export function toggleExpression(name: string) {
  // アバターにない表情を出すと、見た目は変わらないのに、まばたきだけ止まるモデルがある
  if (name !== 'neutral' && !runtime.avatar.expressions.includes(name)) return
  runtime.expression = name === 'neutral' || runtime.expression === name ? '' : name
  sync()
}

const ACTIONS: Record<PlainAction, () => void> = { toggleLock, toggleVisible, toggleProp, resetNeutral: startNeutral }

export function runAction(action: ShortcutAction) {
  if (action in ACTIONS) ACTIONS[action as PlainAction]()
  else toggleExpression(action.slice('expression:'.length))
}
