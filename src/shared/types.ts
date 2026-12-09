import type { Neutral } from './motion.ts'
import type { Settings, SettingsPatch, ShortcutAction } from './settings.ts'

export type Role = 'overlay' | 'control' | 'tracker' | 'calibration'
export type Vec3 = [number, number, number]

/** 左右の手。点は MediaPipe の 21 点で、アバター座標 (x=本人の左, y=上, z=手前) に変換済み */
export interface HandSample {
  points: Vec3[]
  /** 肩→肘、肘→手首の向き (正規化していない) */
  upper: Vec3
  lower: Vec3
}

/** カメラ 1 コマ分の認識結果。映像そのものは含まない */
export interface MotionFrame {
  face: null | {
    /** ラジアン。yaw+ = 本人の左向き, pitch+ = 下向き, roll+ = 本人の左側が上がる */
    yaw: number
    pitch: number
    roll: number
    /** cm。x+ = 本人の左, y+ = 上, z+ = カメラ側 */
    position: Vec3
    shapes: Record<string, number>
  }
  body: null | { roll: number; yaw: number }
  leftHand: HandSample | null
  rightHand: HandSample | null
}

export interface MicFrame {
  active: boolean
  /** 0-1 */
  level: number
  /** 0 = こもった音 (お/う), 1 = 明るい音 (い/え) */
  brightness: number
}

/** キャリブレーション画面に重ねる点 (0-1 の画像座標)。直接カメラ映像を出せない環境だけ中継画像も付く */
export interface PreviewPoints {
  face: [number, number][]
  pose: [number, number][]
  image?: Uint8Array
}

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

export interface ObsStatus {
  state: 'off' | 'running' | 'error'
  error: string
  url: string
  clients: number
}

export interface ObsSetupRequest {
  password: string
}

export interface ObsSetupResult {
  ok: boolean
  message: string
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

/** renderer → main (応答あり) */
export interface InvokeMap {
  'state:get': () => AppState
  'settings:patch': (patch: SettingsPatch) => void
  'settings:reset': (section: 'view' | 'sensitivity' | 'shortcuts' | 'position') => void
  'vrm:choose': () => void
  'vrm:open': (path: string) => void
  'vrm:read': () => VrmFile
  'calibration:open': () => boolean
  'calibration:close': () => void
  'neutral:reset': () => void
  'expression:toggle': (name: string) => void
  'shortcuts:suspend': (suspended: boolean) => void
  'iphone:regeneratePin': () => void
  'obs:regenerateToken': () => void
  'obs:copyUrl': () => boolean
  'obs:setup': (request: ObsSetupRequest) => ObsSetupResult
}

/** renderer → main (応答なし) */
export interface SendMap {
  'overlay:drag': (phase: 'start' | 'move' | 'end') => void
  'overlay:zoom': (factor: number) => void
  'overlay:lock': () => void
  /** GPU のリセットなどで描画できなくなり、自力で戻れない */
  'overlay:lost': () => void
  'avatar:status': (status: AvatarStatus) => void
  'tracker:ready': () => void
  'tracker:status': (status: TrackerStatus) => void
  'tracker:devices': (devices: Devices) => void
  'tracker:motion': (frame: MotionFrame) => void
  'tracker:mic': (frame: MicFrame) => void
  'tracker:preview': (points: PreviewPoints) => void
  'calibration:relay': (active: boolean) => void
}

/** main → renderer */
export interface EventMap {
  state: AppState
  'vrm:changed': null
  motion: MotionFrame
  mic: MicFrame
  preview: PreviewPoints
  'tracker:command': TrackerCommand
}

export interface Bridge {
  readonly platform: NodeJS.Platform
  invoke<K extends keyof InvokeMap>(channel: K, ...args: Parameters<InvokeMap[K]>): Promise<ReturnType<InvokeMap[K]>>
  send<K extends keyof SendMap>(channel: K, ...args: Parameters<SendMap[K]>): void
  on<K extends keyof EventMap>(channel: K, listener: (payload: EventMap[K]) => void): () => void
  pathForFile(file: File): string
}
