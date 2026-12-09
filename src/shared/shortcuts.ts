export const EXPRESSIONS = ['neutral', 'happy', 'angry', 'sad', 'relaxed', 'surprised'] as const
export type ExpressionPreset = (typeof EXPRESSIONS)[number]

export const SHORTCUT_ACTIONS = [
  ...EXPRESSIONS.map((e) => `expression:${e}` as const),
  'toggleLock',
  'toggleVisible',
  'toggleProp',
  'resetNeutral'
] as const
export type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number]
/** 表情の切替以外の操作 */
export type PlainAction = Exclude<ShortcutAction, `expression:${string}`>

const MODIFIERS = new Map([
  ['control', 'Control'],
  ['ctrl', 'Control'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['shift', 'Shift'],
  ['command', 'Command'],
  ['cmd', 'Command']
])
const NAMED_KEYS = ['Up', 'Down', 'Left', 'Right', 'Space', 'Insert', 'Home', 'End', 'PageUp', 'PageDown']

/**
 * ショートカットの表記を揃える。使えない組み合わせは null。
 * 全アプリ共通で効くため、普段の文字入力や macOS の基本操作を奪わないよう、
 * Ctrl か Alt を含むもの、Command + Shift を含むもの、F1〜F12 だけを認める
 */
export function normalizeShortcut(value: string): string | null {
  if (value === '') return ''
  const parts = value.split('+')
  const last = parts.pop()!
  const modifiers = parts.map((p) => MODIFIERS.get(p.toLowerCase()))
  const key = /^([a-z]|\d|f([1-9]|1[0-2]))$/i.test(last)
    ? last.toUpperCase()
    : /^num\d$/i.test(last)
      ? last.toLowerCase()
      : NAMED_KEYS.find((k) => k.toLowerCase() === last.toLowerCase())
  if (!key || modifiers.includes(undefined) || new Set(modifiers).size !== modifiers.length) return null
  const hasUsableModifier =
    modifiers.includes('Control') ||
    modifiers.includes('Alt') ||
    (modifiers.includes('Command') && modifiers.includes('Shift'))
  if (!hasUsableModifier && !/^F\d/.test(key)) return null
  return [...['Control', 'Alt', 'Shift', 'Command'].filter((m) => modifiers.includes(m)), key].join('+')
}

/** 画面に出すときのキーの名前。未設定なら空 */
export const shortcutLabel = (value: string, mac: boolean) => {
  const names: Record<string, string> = mac ? { Control: 'Ctrl', Alt: 'Option', Command: 'Cmd' } : { Control: 'Ctrl' }
  return value.split('+').map((key) => names[key] ?? key).join(' + ')
}
