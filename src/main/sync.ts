import type { TrackerCommand } from '../shared/state.ts'
import { TRACKING_SOURCES, type TrackingSourceId } from '../shared/tracking-source.ts'
import { getState, isPresent, isShowable, runtime, store } from './app-state.ts'
import { isRelaying } from './calibration.ts'
import { syncActivationPolicy } from './dock.ts'
import { obsServer } from './obs/service.ts'
import { applyOverlay } from './overlay/window.ts'
import { keepAwake } from './power.ts'
import { isDown } from './recovery.ts'
import { iphoneReceiver } from './tracking/iphone.ts'
import { cancelNeutral } from './tracking/neutral.ts'
import { ensureTracker, sendTrackerCommand } from './tracking/tracker.ts'
import { updateTray } from './tray.ts'
import { emit, getWindow } from './windows.ts'

/** 設定と状態から、ウィンドウ・トラッキング・トレイのあるべき姿を決めて全体に配る。app-state.ts の sync() から呼ばれる */
export function applyState() {
  const { tracking, lipsync, performance, obs, app } = store.settings
  const { calibrating, avatar } = runtime

  obsServer.sync({ enabled: obs.enabled, port: obs.port, token: obs.token })
  const obsActive = runtime.obs.state === 'running' && runtime.obs.clients > 0 && isShowable()
  const hideDesktopForObs = obs.hideDesktopOverlay && obsActive
  const hasAvatar = avatar.state === 'ready' || avatar.state === 'loading' || Boolean(avatar.name)
  // キャリブレーション中はアバターを必ず隠す。アバター未選択の案内枠は、操作パネルが開いている間だけ出す
  runtime.rendering = isShowable() && !isDown('overlay') && !hideDesktopForObs && (hasAvatar || Boolean(getWindow('control')))
  applyOverlay()
  getWindow('control')?.setContentProtection(app.hidePanelFromCapture)

  // 表示していない間はカメラも iPhone 受信もマイクも止める
  const active = runtime.rendering || obsActive || (calibrating && isPresent())
  const isUsed = (source: TrackingSourceId) =>
    active && tracking.source === source && TRACKING_SOURCES[source].isEnabled(tracking)
  const wantIphone = isUsed('iphone') && !calibrating
  const command: TrackerCommand = {
    camera: isUsed('camera') || (active && calibrating),
    mic: active && lipsync.micEnabled,
    preview: calibrating,
    previewImage: calibrating && isRelaying()
  }
  iphoneReceiver.sync({
    active: wantIphone,
    port: tracking.iphonePort,
    pin: tracking.iphonePin,
    pose: tracking.pose,
    hands: tracking.hands,
    fps: performance.fps
  })
  keepAwake(command.camera || command.mic || wantIphone)
  if (!command.camera && !wantIphone) cancelNeutral()
  ensureTracker(command)

  emit('state', getState())
  obsServer.broadcastState()
  sendTrackerCommand(command)
  syncActivationPolicy()
  updateTray()
}
