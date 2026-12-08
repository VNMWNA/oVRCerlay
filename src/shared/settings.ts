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

export const DEFAULT_SETTINGS = {
  vrmPath: '',
  overlay: {
    /** null のときは主ディスプレイ右下に置く */
    x: null as number | null,
    y: null as number | null,
    width: 420,
    height: 560,
    visible: true,
    locked: false,
    alwaysOnTop: true
  },
  view: { flip: false, height: 0, distance: 1, offsetX: 0, light: 1 },
  avatar: { prop: true },
  tracking: {
    source: 'camera' as 'camera' | 'iphone',
    cameraEnabled: false,
    cameraId: '',
    resolution: '640x480' as '320x240' | '640x480' | '1280x720',
    cameraFps: 30 as 15 | 30,
    delegate: 'GPU' as 'GPU' | 'CPU',
    pose: true,
    hands: false,
    mirror: true,
    linkBlink: false,
    /** Webカメラとは別に持つ。入力元を切り替えただけで PC のカメラや LAN の受信が始まらないようにする */
    iphoneEnabled: false,
    iphonePort: 39540,
    iphonePin: ''
  },
  obs: {
    enabled: false,
    port: 39550,
    token: '',
    width: 1280,
    height: 720,
    hideDesktopOverlay: false,
    wsPort: 4455
  },
  lipsync: {
    micEnabled: false,
    micId: '',
    mode: 'both' as 'camera' | 'mic' | 'both',
    /** マイクの無音しきい値 (dBFS) */
    gate: -50,
    gain: 1
  },
  sensitivity: { yaw: 1, pitch: 1, roll: 1, position: 1, body: 1, blink: 1, brow: 1, mouth: 1, gaze: 1 },
  smoothing: { head: 0.4, body: 0.6, face: 0.2, hands: 0.6 },
  performance: { fps: 60 as 30 | 60, pixelRatio: 1 },
  app: { openPanelOnStart: true, hidePanelFromCapture: true },
  shortcuts: {
    'expression:neutral': 'Control+Alt+0',
    'expression:happy': 'Control+Alt+1',
    'expression:angry': 'Control+Alt+2',
    'expression:sad': 'Control+Alt+3',
    'expression:relaxed': 'Control+Alt+4',
    'expression:surprised': 'Control+Alt+5',
    toggleLock: 'Control+Alt+L',
    toggleVisible: 'Control+Alt+H',
    toggleProp: 'Control+Alt+K',
    resetNeutral: 'Control+Alt+N'
  } as Record<ShortcutAction, string>
}

export type Settings = typeof DEFAULT_SETTINGS
export type SettingsPatch = { [K in keyof Settings]?: Settings[K] extends object ? Partial<Settings[K]> : Settings[K] }

/** オーバーレイの大きさの範囲 (px) */
export const OVERLAY_SIZE = { minWidth: 120, minHeight: 160, max: 3840 } as const

/** 縦横比を保てる範囲で拡大・縮小する */
export function scaleOverlay({ width, height }: { width: number; height: number }, factor: number) {
  const { minWidth, minHeight, max } = OVERLAY_SIZE
  const f = Math.min(Math.max(factor, minWidth / width, minHeight / height), max / width, max / height)
  return { width: width * f, height: height * f }
}

/** 認識側がカメラを開き直す必要のある設定をまとめた文字列 */
export const cameraKey = (t: Settings['tracking']) =>
  JSON.stringify([t.cameraId, t.resolution, t.cameraFps, t.delegate, t.pose, t.hands])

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

type Range = readonly [min: number, max: number]
const sens: Range = [0, 3]
const RANGES: Record<string, Range> = {
  'overlay.width': [OVERLAY_SIZE.minWidth, OVERLAY_SIZE.max],
  'overlay.height': [OVERLAY_SIZE.minHeight, OVERLAY_SIZE.max],
  'tracking.iphonePort': [1024, 65535],
  'obs.port': [1024, 65535],
  'obs.width': [160, 3840],
  'obs.height': [160, 2160],
  'obs.wsPort': [1024, 65535],
  'view.height': [-1.5, 1],
  'view.distance': [0.3, 5],
  'view.offsetX': [-1, 1],
  'view.light': [0.2, 2],
  'lipsync.gate': [-80, -10],
  'lipsync.gain': [0.2, 4],
  'smoothing.head': [0, 1],
  'smoothing.body': [0, 1],
  'smoothing.face': [0, 1],
  'smoothing.hands': [0, 1],
  'performance.pixelRatio': [0.5, 2],
  ...Object.fromEntries(Object.keys(DEFAULT_SETTINGS.sensitivity).map((k) => [`sensitivity.${k}`, sens]))
}

const CHOICES: Record<string, readonly unknown[]> = {
  'tracking.source': ['camera', 'iphone'],
  'tracking.resolution': ['320x240', '640x480', '1280x720'],
  'tracking.cameraFps': [15, 30],
  'tracking.delegate': ['GPU', 'CPU'],
  'lipsync.mode': ['camera', 'mic', 'both'],
  'performance.fps': [30, 60]
}

const NULLABLE_INT = new Set(['overlay.x', 'overlay.y'])
const INTEGER = new Set([
  'overlay.width',
  'overlay.height',
  'tracking.iphonePort',
  'obs.port',
  'obs.width',
  'obs.height',
  'obs.wsPort'
])

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function sanitizeValue(path: string, value: unknown, current: unknown): unknown {
  if (NULLABLE_INT.has(path)) {
    if (value === null) return null
    return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : current
  }
  const choices = CHOICES[path]
  if (choices) return choices.includes(value) ? value : current
  if (typeof value !== typeof current) return current
  if (typeof value === 'string') {
    if (path.startsWith('shortcuts.')) return normalizeShortcut(value) ?? current
    if (path === 'tracking.iphonePin') return value === '' || /^\d{6}$/.test(value) ? value : current
    if (path === 'obs.token') return value === '' || /^[0-9a-f]{16,64}$/i.test(value) ? value : current
    return value.length <= 4096 ? value : current
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return current
    const [min, max] = RANGES[path] ?? [-Infinity, Infinity]
    const clamped = Math.min(max, Math.max(min, value))
    return INTEGER.has(path) ? Math.round(clamped) : clamped
  }
  return value
}

/** base に patch を重ねる。未知のキー・不正な型は無視し、数値は範囲内に丸める。 */
export function mergeSettings(base: Settings, patch: unknown): Settings {
  const next = structuredClone(base) as unknown as Record<string, unknown>
  if (!isRecord(patch)) return next as unknown as Settings
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!Object.hasOwn(patch, key)) continue
    const current = next[key]
    const value = patch[key]
    if (isRecord(current)) {
      if (!isRecord(value)) continue
      for (const sub of Object.keys(current)) {
        if (Object.hasOwn(value, sub)) current[sub] = sanitizeValue(`${key}.${sub}`, value[sub], current[sub])
      }
    } else {
      next[key] = sanitizeValue(key, value, current)
    }
  }
  return next as unknown as Settings
}
