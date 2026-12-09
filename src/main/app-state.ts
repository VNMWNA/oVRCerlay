// アプリ全体で共有する設定と状態。どの機能も、ここを書き換えてから sync() を呼ぶ。
import { IPHONE_OFF, OBS_OFF, TRACKER_OFF, type AppState, type RuntimeState } from '../shared/state.ts'
import { Store } from './settings/store.ts'
import { emit } from './windows.ts'

export const store = new Store()

export const runtime: Omit<RuntimeState, 'neutral'> = {
  calibrating: false,
  rendering: false,
  expression: '',
  avatar: { loadId: 0, state: 'none', name: '', version: '', error: '', expressions: [], browSupport: false, prop: '' },
  tracker: TRACKER_OFF,
  iphone: IPHONE_OFF,
  obs: OBS_OFF,
  devices: { cameras: [], mics: [] },
  neutralState: 'idle',
  failedShortcuts: []
}

/** 画面には配らない、アプリ自体の状態。locked と suspended は PC のロック中・スリープ中 */
export const lifecycle = { quitting: false, locked: false, suspended: false }

export const isPresent = () => !lifecycle.locked && !lifecycle.suspended

/** アバターを人に見せてよいか。デスクトップと OBS で共通 */
export const isShowable = () => store.settings.overlay.visible && !runtime.calibrating && isPresent()

export const getState = (): AppState => ({ settings: store.settings, runtime: { ...runtime, neutral: store.neutral } })

let apply = () => {}
let applying = false

/** sync() で行う処理を決める。起動時に一度だけ呼ぶ */
export const setApply = (fn: () => void) => {
  apply = fn
}

/** 設定と状態を、ウィンドウやトラッキングに反映して全体に配る。反映の途中で呼ばれたものは、その反映に含まれる */
export function sync() {
  if (lifecycle.quitting || applying) return
  applying = true
  try {
    apply()
  } finally {
    applying = false
  }
}

/** 表示だけに使う値が変わったとき、操作する画面にだけ知らせる */
export function publish() {
  if (!applying) emit('state', getState(), ['control', 'calibration'])
}
