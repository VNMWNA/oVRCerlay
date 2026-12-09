// カメラとマイクの認識を行う、非表示の画面の管理
import { TRACKER_OFF, type TrackerCommand } from '../../shared/state.ts'
import { publish, runtime, sync } from '../app-state.ts'
import { isDown, recovery } from '../recovery.ts'
import { parseDevices, parseMic, parseMotion, parseTrackerStatus } from '../validate.ts'
import { createWindow, emit, getWindow } from '../windows.ts'
import { onMic, onMotion } from './motion.ts'

let ready = false

/** カメラ・マイクを扱う唯一の常駐ページ。ウィンドウとして表示されることはない */
const createTracker = () =>
  createWindow('tracker', {
    width: 320,
    height: 240,
    skipTaskbar: true,
    focusable: false,
    webPreferences: { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' }
  })

const recoverTracker = recovery('tracker', sync, () => {
  const error = '認識処理が繰り返し停止しました。アプリを再起動してください'
  runtime.tracker = { ...TRACKER_OFF, camera: 'error', mic: 'error', cameraError: error, micError: error }
})

function trackerGone() {
  ready = false
  runtime.tracker = TRACKER_OFF
  recoverTracker()
}

/** カメラ・マイクを使うときと、操作パネルに機器の一覧を出すときに用意する */
export function ensureTracker({ camera, mic }: TrackerCommand) {
  if (getWindow('tracker') || isDown('tracker') || !(camera || mic || getWindow('control'))) return
  ready = false
  createTracker().webContents.on('render-process-gone', trackerGone)
}

export function sendTrackerCommand(command: TrackerCommand) {
  if (ready) emit('tracker:command', command)
}

export function onTrackerReady() {
  ready = true
  sync()
}

export function onTrackerStatus(value: unknown) {
  const status = parseTrackerStatus(value)
  if (!status) return
  runtime.tracker = status
  publish()
}

export function onTrackerDevices(value: unknown) {
  const devices = parseDevices(value)
  if (!devices) return
  runtime.devices = devices
  publish()
}

export function onTrackerMotion(value: unknown) {
  const frame = parseMotion(value)
  if (frame) onMotion(frame, 'camera')
}

export function onTrackerMic(value: unknown) {
  const frame = parseMic(value)
  if (frame) onMic(frame)
}
