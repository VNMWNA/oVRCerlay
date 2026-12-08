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
    /** ロック解除中に枠と操作の案内を出すか */
    frame: true,
    alwaysOnTop: true
  },
  view: { flip: false, height: 0, distance: 1, offsetX: 0, light: 1 },
  avatar: { prop: true },
  tracking: {
    cameraEnabled: false,
    cameraId: '',
    resolution: '640x480' as '320x240' | '640x480' | '1280x720',
    cameraFps: 30 as 15 | 30,
    delegate: 'GPU' as 'GPU' | 'CPU',
    pose: true,
    hands: false,
    mirror: true,
    linkBlink: false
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
  smoothing: { head: 0.4, body: 0.6, face: 0.2 },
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

type Range = readonly [min: number, max: number]
const sens: Range = [0, 3]
const RANGES: Record<string, Range> = {
  'overlay.width': [120, 3840],
  'overlay.height': [160, 3840],
  'view.height': [-1.5, 1],
  'view.distance': [0.3, 5],
  'view.offsetX': [-1, 1],
  'view.light': [0.2, 2],
  'lipsync.gate': [-80, -10],
  'lipsync.gain': [0.2, 4],
  'smoothing.head': [0, 1],
  'smoothing.body': [0, 1],
  'smoothing.face': [0, 1],
  'performance.pixelRatio': [0.5, 2],
  ...Object.fromEntries(Object.keys(DEFAULT_SETTINGS.sensitivity).map((k) => [`sensitivity.${k}`, sens]))
}

const CHOICES: Record<string, readonly unknown[]> = {
  'tracking.resolution': ['320x240', '640x480', '1280x720'],
  'tracking.cameraFps': [15, 30],
  'tracking.delegate': ['GPU', 'CPU'],
  'lipsync.mode': ['camera', 'mic', 'both'],
  'performance.fps': [30, 60]
}

const NULLABLE_INT = new Set(['overlay.x', 'overlay.y'])
const INTEGER = new Set(['overlay.width', 'overlay.height'])

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function sanitizeValue(path: string, value: unknown, current: unknown): unknown {
  if (NULLABLE_INT.has(path)) {
    if (value === null) return null
    return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : current
  }
  const choices = CHOICES[path]
  if (choices) return choices.includes(value) ? value : current
  if (typeof value !== typeof current) return current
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
