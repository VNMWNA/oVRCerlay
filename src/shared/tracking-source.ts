import type { Settings } from './settings.ts'
import type { RuntimeState } from './state.ts'

export type TrackingSourceId = Settings['tracking']['source']

interface TrackingSource {
  label: string
  /** 利用者が ON にしているか */
  isEnabled(tracking: Settings['tracking']): boolean
  /** 認識結果が届く状態か */
  isReceiving(runtime: Pick<RuntimeState, 'tracker' | 'iphone'>): boolean
  /** PC のカメラ映像を見ながら合わせる、調整画面を使えるか */
  hasCalibration: boolean
  /** 基準姿勢を取れなかったときの案内 */
  neutralHint: string
}

/** 認識に使う機器ごとの違い。種類を増やすときは、設定の tracking.source とここに足す */
export const TRACKING_SOURCES: Record<TrackingSourceId, TrackingSource> = {
  camera: {
    label: 'Webカメラ（このPC）',
    isEnabled: (tracking) => tracking.cameraEnabled,
    isReceiving: ({ tracker }) => tracker.camera === 'on',
    hasCalibration: true,
    neutralHint: 'カメラをONにし、顔が映る位置で試してください。'
  },
  iphone: {
    label: 'iPhone（専用アプリ・高精細）',
    isEnabled: (tracking) => tracking.iphoneEnabled,
    isReceiving: ({ iphone }) => iphone.state === 'connected',
    hasCalibration: false,
    neutralHint: 'iPhone を接続し、顔が映る位置で試してください。'
  }
}

export const trackingSource = ({ tracking }: Settings) => TRACKING_SOURCES[tracking.source]
