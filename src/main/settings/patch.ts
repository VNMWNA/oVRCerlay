import { isRecord } from '../../shared/guards.ts'
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../shared/settings.ts'
import { store, sync } from '../app-state.ts'
import { resolveBounds, settleOverlay } from '../overlay/placement.ts'
import { generateIphonePin, generateObsToken } from '../secrets.ts'

type Listener = (before: Settings, next: Settings) => void
const listeners: Listener[] = []

/** 設定が変わった直後、全体に反映する前に行う処理を加える */
export const onSettingsChange = (listener: Listener) => void listeners.push(listener)

/** 読み込むファイルとペアリング用シークレットは、専用の操作からしか変えられない */
function withoutProtected(patch: unknown, { vrmPath, tracking, obs }: Settings) {
  if (!isRecord(patch)) return patch
  return {
    ...patch,
    vrmPath,
    ...(isRecord(patch.tracking) ? { tracking: { ...patch.tracking, iphonePin: tracking.iphonePin } } : {}),
    ...(isRecord(patch.obs) ? { obs: { ...patch.obs, token: obs.token } } : {})
  }
}

export function patchSettings(patch: unknown) {
  const before = store.settings
  const next = mergeSettings(before, withoutProtected(patch, before))
  settleOverlay(before.overlay, next.overlay)
  store.settings = next
  for (const listener of listeners) listener(before, next)
  store.saveSoon()
  sync()
}

export function resetSettings(section: unknown) {
  if (section === 'position') {
    const { width, height } = DEFAULT_SETTINGS.overlay
    patchSettings({ overlay: resolveBounds({ x: null, y: null, width, height }) })
  } else if (section === 'sensitivity') {
    patchSettings({ sensitivity: DEFAULT_SETTINGS.sensitivity, smoothing: DEFAULT_SETTINGS.smoothing })
  } else if (section === 'view' || section === 'shortcuts') {
    patchSettings({ [section]: DEFAULT_SETTINGS[section] })
  }
}

const setIphonePin = () => {
  store.settings = mergeSettings(store.settings, { tracking: { iphonePin: generateIphonePin() } })
  store.saveSoon()
}

const setObsToken = () => {
  store.settings = mergeSettings(store.settings, { obs: { token: generateObsToken() } })
  store.saveSoon()
}

/** 初回の起動で、iPhone のペアリングコードと OBS の URL に入れるトークンを作る */
export function ensureSecrets() {
  if (!store.settings.tracking.iphonePin) setIphonePin()
  if (!store.settings.obs.token) setObsToken()
}

export function regenerateIphonePin() {
  setIphonePin()
  sync()
}

export function regenerateObsToken() {
  setObsToken()
  sync()
}
