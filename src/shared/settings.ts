import { choice, code, flag, integer, position, protect, range, shortcut, text, type Field, type RangeField } from './fields.ts'
import { isRecord } from './guards.ts'
import type { ShortcutAction } from './shortcuts.ts'

const port = (initial: number) => integer(initial, 1024, 65535)
const sensitivity = () => range(1, 0, 3)
const smoothing = (initial: number) => range(initial, 0, 1)

/**
 * 設定のすべて。項目を足すときは、ここに 1 行書く。
 * 型・初期値・保存データの確認・操作パネルのつまみの範囲は、すべてここから決まる
 */
const SCHEMA = {
  vrmPath: protect(text()),
  overlay: {
    /** null のときは主ディスプレイ右下に置く */
    x: position(),
    y: position(),
    width: integer(420, 120, 3840),
    height: integer(560, 160, 3840),
    visible: flag(true),
    locked: flag(false),
    alwaysOnTop: flag(true)
  },
  view: {
    flip: flag(false),
    height: range(0, -1, 0.5),
    distance: range(1, 0.3, 5),
    offsetX: range(0, -1, 1),
    light: range(1, 0.2, 2)
  },
  avatar: { prop: flag(true) },
  tracking: {
    source: choice('camera', ['camera', 'iphone']),
    cameraEnabled: flag(false),
    cameraId: text(),
    resolution: choice('640x480', ['320x240', '640x480', '1280x720']),
    cameraFps: choice(30, [15, 30]),
    delegate: choice('GPU', ['GPU', 'CPU']),
    pose: flag(true),
    hands: flag(false),
    mirror: flag(true),
    linkBlink: flag(false),
    /** Webカメラとは別に持つ。入力元を切り替えただけで PC のカメラや LAN の受信が始まらないようにする */
    iphoneEnabled: flag(false),
    iphonePort: port(39540),
    iphonePin: protect(code(/^\d{6}$/))
  },
  obs: {
    enabled: flag(false),
    port: port(39550),
    token: protect(code(/^[0-9a-f]{16,64}$/i)),
    width: integer(1280, 160, 3840),
    height: integer(720, 160, 2160),
    hideDesktopOverlay: flag(false),
    wsPort: port(4455)
  },
  lipsync: {
    micEnabled: flag(false),
    micId: text(),
    mode: choice('both', ['camera', 'mic', 'both']),
    /** マイクの無音しきい値 (dBFS) */
    gate: range(-50, -80, -10),
    gain: range(1, 0.2, 4)
  },
  sensitivity: {
    yaw: sensitivity(),
    pitch: sensitivity(),
    roll: sensitivity(),
    position: sensitivity(),
    body: sensitivity(),
    blink: sensitivity(),
    brow: sensitivity(),
    mouth: sensitivity(),
    gaze: sensitivity()
  },
  smoothing: { head: smoothing(0.4), body: smoothing(0.6), face: smoothing(0.2), hands: smoothing(0.6) },
  performance: { fps: choice(60, [30, 60]), pixelRatio: range(1, 0.5, 2) },
  app: { openPanelOnStart: flag(true), hidePanelFromCapture: flag(true) },
  shortcuts: {
    'expression:neutral': shortcut('Control+Alt+0'),
    'expression:happy': shortcut('Control+Alt+1'),
    'expression:angry': shortcut('Control+Alt+2'),
    'expression:sad': shortcut('Control+Alt+3'),
    'expression:relaxed': shortcut('Control+Alt+4'),
    'expression:surprised': shortcut('Control+Alt+5'),
    toggleLock: shortcut('Control+Alt+L'),
    toggleVisible: shortcut('Control+Alt+H'),
    toggleProp: shortcut('Control+Alt+K'),
    resetNeutral: shortcut('Control+Alt+N')
  } satisfies Record<ShortcutAction, Field<string>>
}

type Schema = typeof SCHEMA
type Values<T> = { [K in keyof T]: T[K] extends Field<infer V> ? V : Values<T[K]> }
export type Settings = Values<Schema>
export type SettingsPatch = { [K in keyof Settings]?: Settings[K] extends object ? Partial<Settings[K]> : Settings[K] }

/** "view.distance" のような、設定の場所を表す文字列。T を渡すと、その型の値が入るものだけになる */
export type SettingPath<T = unknown> = {
  [S in keyof Settings]: Settings[S] extends object
    ? { [K in keyof Settings[S] & string]: Settings[S][K] extends T ? `${S}.${K}` : never }[keyof Settings[S] & string]
    : never
}[keyof Settings]

/** その場所に入る値の型 */
export type SettingValue<P extends SettingPath> = P extends `${infer S extends keyof Settings}.${infer K}`
  ? K extends keyof Settings[S]
    ? Settings[S][K]
    : never
  : never

/** 最小と最大のある設定の場所 */
export type RangePath = {
  [S in keyof Schema]: { [K in keyof Schema[S] & string]: Schema[S][K] extends RangeField ? `${S}.${K}` : never }[keyof Schema[S] & string]
}[keyof Schema]

type Node = Field<unknown> | Record<string, Field<unknown>>
const isField = (node: Node): node is Field<unknown> => typeof node.parse === 'function'
const entries = Object.entries(SCHEMA) as [string, Node][]

export const DEFAULT_SETTINGS = Object.fromEntries(
  entries.map(([key, node]) => [
    key,
    isField(node) ? node.initial : Object.fromEntries(Object.entries(node).map(([sub, field]) => [sub, field.initial]))
  ])
) as Settings

export function rangeOf(path: RangePath): { min: number; max: number } {
  const [section, key] = path.split('.') as [string, string]
  const { min, max } = (SCHEMA as unknown as Record<string, Record<string, RangeField>>)[section]![key]!
  return { min, max }
}

function merge(base: Settings, patch: unknown, accepts: (field: Field<unknown>) => boolean): Settings {
  const next = structuredClone(base)
  const apply = (target: Record<string, unknown>, key: string, field: Field<unknown>, values: Record<string, unknown>) => {
    if (!Object.hasOwn(values, key) || !accepts(field)) return
    const value = field.parse(values[key])
    if (value !== undefined) target[key] = value
  }
  if (!isRecord(patch)) return next
  const root = next as unknown as Record<string, unknown>
  for (const [key, node] of entries) {
    const values = Object.hasOwn(patch, key) ? patch[key] : undefined
    if (isField(node)) apply(root, key, node, patch)
    else if (isRecord(values)) {
      for (const [sub, field] of Object.entries(node)) apply(root[key] as Record<string, unknown>, sub, field, values)
    }
  }
  return next
}

/** base に patch を重ねる。未知のキー・不正な型は無視し、数値は範囲内に丸める。 */
export const mergeSettings = (base: Settings, patch: unknown) => merge(base, patch, () => true)

/** 画面から届いた patch を重ねる。読み込むファイルとペアリング用シークレットは変えさせない */
export const mergeScreenPatch = (base: Settings, patch: unknown) => merge(base, patch, (field) => !field.isProtected)

/** 縦横比を保てる範囲で拡大・縮小する */
export function scaleOverlay({ width, height }: { width: number; height: number }, factor: number) {
  const { width: w, height: h } = SCHEMA.overlay
  const f = Math.min(Math.max(factor, w.min / width, h.min / height), w.max / width, h.max / height)
  return { width: width * f, height: height * f }
}

/** 認識側がカメラを開き直す必要のある設定をまとめた文字列 */
export const cameraKey = (t: Settings['tracking']) =>
  JSON.stringify([t.cameraId, t.resolution, t.cameraFps, t.delegate, t.pose, t.hands])
