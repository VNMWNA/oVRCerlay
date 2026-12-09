import type { IphoneStatus, TrackerStatus } from '../../../shared/state.ts'
import { TRACKING_SOURCES, trackingSource, type TrackingSourceId } from '../../../shared/tracking-source.ts'
import {
  choice, deviceChoice, h, neutralControl, numberField, onState, section, sensitivityRows, smoothingRows, toggle
} from '../../ui/form.ts'
import { pairingCard } from '../pairing.ts'
import { resetButton } from '../reset.ts'

const { bridge } = window

const speed = ({ fps, inferenceMs }: { fps: number; inferenceMs: number }) =>
  `${fps.toFixed(0)} fps・1コマ ${inferenceMs.toFixed(1)} ms`
const face = (detected: boolean) => (detected ? '顔を認識中' : '顔が見つかりません')

function cameraStatus(t: TrackerStatus) {
  if (t.camera === 'starting') return 'カメラと認識モデルを準備中…'
  return t.camera === 'on' ? `${face(t.faceDetected)}・${speed(t)}` : '停止中'
}

function iphoneStatus(iphone: IphoneStatus) {
  if (iphone.state === 'waiting') return `待機中（UDP ${iphone.port}）— iPhone アプリから接続してください`
  if (iphone.state === 'error') return '受信エラー'
  if (iphone.state === 'off') return '停止中'
  const extras = [iphone.hasBody && '体', iphone.hasHands && '手'].filter(Boolean).join('・')
  return `接続中（${iphone.deviceName}）・${face(iphone.faceDetected)}${extras ? `・${extras}検出` : ''}・${speed(iphone)}`
}

function webcamSection() {
  const status = h('small', { role: 'status' })
  const error = h('small', { class: 'warning', role: 'status' })
  const root = section(
    'Webカメラ',
    toggle('tracking.cameraEnabled', 'カメラで動かす', '映像は認識だけに使い、表示・保存・送信しません'),
    deviceChoice('tracking.cameraId', 'カメラ', 'cameras'),
    status,
    error
  )
  onState(({ runtime: { tracker } }) => {
    status.textContent = cameraStatus(tracker)
    error.textContent = tracker.cameraError
  })
  return root
}

function iphoneSection() {
  const status = h('small', { role: 'status' })
  const error = h('small', { class: 'warning', role: 'status' })
  const root = section(
    'iPhone（専用アプリ・ARKit + Vision）',
    toggle('tracking.iphoneEnabled', 'iPhone で動かす', 'iPhone 側で顔・体・手を処理し、数値だけを LAN 受信します（Mac / Windows 共通）'),
    status,
    error,
    pairingCard(),
    numberField('tracking.iphonePort', '受信ポート (UDP)', '同一 Wi-Fi 上の iPhone から待ち受けるポート'),
    h('small', {}, 'iPhone アプリ（ios/oVRCerlayTracker）で QR コードを読み取るか「LAN から自動検出」するとすぐ接続できます。映像は一切送信されません。')
  )
  onState(({ runtime: { iphone } }) => {
    status.textContent = iphoneStatus(iphone)
    error.textContent = iphone.error
  })
  return root
}

/** 機器ごとの設定。選んでいる機器のものだけを出す */
const SOURCE_SECTIONS: Record<TrackingSourceId, () => HTMLElement> = { camera: webcamSection, iphone: iphoneSection }
const sourceIds = Object.keys(SOURCE_SECTIONS) as TrackingSourceId[]

const sourceSections = () =>
  sourceIds.map((id) => {
    const root = SOURCE_SECTIONS[id]()
    onState(({ settings }) => (root.hidden = settings.tracking.source !== id))
    return root
  })

function calibrationRow() {
  const root = h(
    'div',
    { class: 'row' },
    h('span', {}, 'キャリブレーション画面', h('small', {}, '実際のカメラ映像が出ます。開く前に確認があります')),
    h('button', { onclick: () => void bridge.invoke('calibration:open') }, '開く…')
  )
  onState(({ settings }) => (root.hidden = !trackingSource(settings).hasCalibration))
  return root
}

export const trackingTab = () => [
  section(
    'トラッキング元',
    choice(
      'tracking.source',
      '認識に使う機器',
      sourceIds.map((id) => [id, TRACKING_SOURCES[id].label]),
      'iPhone は TrueDepth カメラと iPhone の処理能力を使い、PC の負荷を抑えます'
    )
  ),
  ...sourceSections(),
  section('調整', neutralControl(), calibrationRow()),
  section(
    '動き',
    toggle('tracking.mirror', '鏡のように動かす', '右を向くと、画面でも右を向きます'),
    toggle('tracking.linkBlink', '両目のまばたきを揃える', 'ウインクはできなくなります'),
    toggle('tracking.pose', '肩と体の動きを追う'),
    toggle('tracking.hands', '手の動きを追う', '負荷が増えます')
  ),
  section('感度', ...sensitivityRows(), h('div', { class: 'buttons' }, resetButton('sensitivity', '感度と手ブレ補正を初期値に戻す'))),
  section('手ブレ補正（大きいほど滑らか・遅れ気味）', ...smoothingRows())
]
