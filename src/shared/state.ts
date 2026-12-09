// 画面に配る、アプリの今の状態
import type { Neutral } from './neutral.ts'
import type { RenderSettings } from './render-settings.ts'
import { DEFAULT_SETTINGS, type Settings } from './settings.ts'
import type { ShortcutAction } from './shortcuts.ts'

export interface DeviceInfo {
  id: string
  label: string
}

export interface Devices {
  cameras: DeviceInfo[]
  mics: DeviceInfo[]
}

export interface TrackerCommand {
  camera: boolean
  mic: boolean
  preview: boolean
  previewImage: boolean
}

export interface TrackerStatus {
  camera: 'off' | 'starting' | 'on' | 'error'
  mic: 'off' | 'starting' | 'on' | 'error'
  /** 今のカメラを開いたときの設定 (cameraKey)。設定を変えた直後の、古い 'on' と区別する */
  cameraKey: string
  cameraError: string
  micError: string
  faceDetected: boolean
  fps: number
  inferenceMs: number
  micLevel: number
}

export const TRACKER_OFF: TrackerStatus = {
  camera: 'off', mic: 'off', cameraKey: '', cameraError: '', micError: '', faceDetected: false, fps: 0, inferenceMs: 0, micLevel: 0
}

/** 読み込むアバター。id は結果 (AvatarStatus) との対応付けに使う */
export interface VrmFile {
  id: number
  data: ArrayBuffer | null
  error: string
}

export interface AvatarStatus {
  loadId: number
  state: 'none' | 'loading' | 'ready' | 'error'
  name: string
  version: string
  error: string
  expressions: string[]
  browSupport: boolean
  /** 出し入れできる持ち物の名前。なければ空 */
  prop: string
}

export interface IphoneStatus {
  state: 'off' | 'waiting' | 'connected' | 'error'
  error: string
  deviceName: string
  addresses: string[]
  port: number
  pin: string
  faceDetected: boolean
  fps: number
  inferenceMs: number
  hasBody: boolean
  hasHands: boolean
}

export const IPHONE_OFF: IphoneStatus = {
  state: 'off',
  error: '',
  deviceName: '',
  addresses: [],
  port: DEFAULT_SETTINGS.tracking.iphonePort,
  pin: '',
  faceDetected: false,
  fps: 0,
  inferenceMs: 0,
  hasBody: false,
  hasHands: false
}

export interface ObsStatus {
  state: 'off' | 'running' | 'error'
  error: string
  url: string
  clients: number
}

export const OBS_OFF: ObsStatus = { state: 'off', error: '', url: '', clients: 0 }

/** OBS のページに渡す状態。OBS のページはアプリより古いことがあるので、項目の名前を変えない */
export interface ObsState {
  visible: boolean
  /** 読み込むアバターの番号。なければ 0 */
  vrmId: number
  expression: string
  neutral: Neutral | null
  settings: RenderSettings
}

export interface RuntimeState {
  calibrating: boolean
  rendering: boolean
  expression: string
  avatar: AvatarStatus
  tracker: TrackerStatus
  iphone: IphoneStatus
  obs: ObsStatus
  devices: Devices
  /** 基準姿勢。未設定なら null */
  neutral: Neutral | null
  neutralState: 'idle' | 'collecting' | 'failed'
  /** 他のアプリが使用中などで登録できなかったショートカット */
  failedShortcuts: ShortcutAction[]
}

export interface AppState {
  settings: Settings
  runtime: RuntimeState
}
