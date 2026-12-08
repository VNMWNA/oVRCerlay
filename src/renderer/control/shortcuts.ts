import { SHORTCUT_ACTIONS, type ShortcutAction } from '../../shared/settings.ts'
import { h, onState, patch } from '../ui/form.ts'

const { bridge } = window
const isMac = bridge.platform === 'darwin'

export const EXPRESSION_LABELS: Record<string, string> = {
  neutral: '通常',
  happy: '喜び',
  angry: '怒り',
  sad: '悲しみ',
  relaxed: 'リラックス',
  surprised: '驚き'
}

const ACTION_LABELS: Partial<Record<ShortcutAction, string>> = {
  toggleLock: '位置ロックの切替',
  toggleVisible: '表示 / 非表示',
  toggleProp: '持ち物を出す / しまう',
  resetNeutral: '基準姿勢をリセット'
}

const labelOf = (action: ShortcutAction) =>
  ACTION_LABELS[action] ?? `表情: ${EXPRESSION_LABELS[action.slice('expression:'.length)]}`

const NAMED: Record<string, string> = {
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Space: 'Space', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown'
}

/** 押されたキーを Electron のショートカット表記に直す。使えない組み合わせは null */
function accelerator(e: KeyboardEvent): string | null {
  const { code } = e
  const key = /^Key[A-Z]$/.test(code)
    ? code.slice(3)
    : /^Digit\d$/.test(code)
      ? code.slice(5)
      : /^Numpad\d$/.test(code)
        ? `num${code.slice(6)}`
        : /^F\d{1,2}$/.test(code)
          ? code
          : NAMED[code]
  if (!key) return null
  const modifiers = (isMac
    ? [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Command']
    : [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift']
  ).filter((m) => m !== false)
  // 全アプリ共通で効くため、普段の文字入力や macOS の基本操作を奪う組み合わせは認めない
  if (!/^F\d/.test(code)) {
    const usable = isMac ? e.ctrlKey || e.altKey || (e.metaKey && e.shiftKey) : e.ctrlKey || e.altKey
    if (!usable) return null
  }
  return [...modifiers, key].join('+')
}

const MAC_KEY_NAMES: Record<string, string> = { Control: 'Ctrl', Alt: 'Option', Command: 'Cmd' }
const display = (value: string) => {
  if (!value) return '未設定'
  if (!isMac) return value.replace('Control', 'Ctrl').replaceAll('+', ' + ')
  return value.split('+').map((key) => MAC_KEY_NAMES[key] ?? key).join(' + ')
}

export function shortcutRows() {
  let recording: ShortcutAction | null = null
  const buttons = new Map<ShortcutAction, HTMLButtonElement>()
  let refresh = () => {}

  const stop = () => {
    if (!recording) return
    recording = null
    void bridge.invoke('shortcuts:suspend', false)
    refresh()
  }
  addEventListener('keydown', (e) => {
    if (!recording) return
    e.preventDefault()
    if (e.code === 'Escape') return stop()
    const clear = e.code === 'Backspace' || e.code === 'Delete'
    const value = clear ? '' : accelerator(e)
    if (value === null) return
    patch({ shortcuts: { [recording]: value } })
    stop()
  })
  addEventListener('blur', stop)

  const rows = SHORTCUT_ACTIONS.map((action) => {
    const button = h('button', {
      class: 'key',
      onclick: () => {
        if (recording === action) return stop()
        recording = action
        // 登録済みの組み合わせも入力できるよう、記録中は一時的に止める
        void bridge.invoke('shortcuts:suspend', true)
        refresh()
      }
    })
    buttons.set(action, button)
    return h('div', { class: 'row' }, h('span', {}, labelOf(action)), button)
  })

  const warning = h('small', { class: 'warning', role: 'status' })
  onState(({ settings, runtime }) => {
    refresh = () => {
      for (const [action, button] of buttons) {
        const active = recording === action
        button.textContent = active ? 'キーを押してください' : display(settings.shortcuts[action])
        button.classList.toggle('recording', active)
        button.classList.toggle('failed', !active && !recording && runtime.failedShortcuts.includes(action))
      }
      warning.textContent =
        runtime.failedShortcuts.length && !recording
          ? `使えないキー: ${runtime.failedShortcuts.map(labelOf).join('、')}。重複しているか、他のアプリが使用中です。`
          : ''
    }
    refresh()
  })

  return [
    ...rows,
    warning,
    h(
      'small',
      {},
      isMac
        ? '他アプリ操作中も効きます。Ctrl か Option を含む組み合わせ、Cmd + Shift + キー、または F1〜F12。Delete で解除、Esc で中止。'
        : 'ゲーム中も効きます。Ctrl か Alt を含む組み合わせ、または F1〜F12。Delete で解除、Esc で中止。'
    )
  ]
}
