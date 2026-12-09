import { dialog } from 'electron'
import { isPresent, lifecycle, runtime, sync } from './app-state.ts'
import { syncActivationPolicy } from './dock.ts'
import { ICON } from './paths.ts'
import { isMac } from './platform.ts'
import { parsePreview } from './validate.ts'
import { closeOnCrash, createWindow, emit, getWindow } from './windows.ts'

let confirming = false
/** 調整画面が自分でカメラを開けず、認識側の映像を中継しているとき true */
let relaying = false

export const isRelaying = () => relaying

function createCalibration() {
  const win = createWindow('calibration', {
    width: 720,
    height: 780,
    minWidth: 560,
    minHeight: 600,
    title: 'oVRCerlay キャリブレーション（カメラ映像表示中）',
    backgroundColor: '#14181d',
    webPreferences: { autoplayPolicy: 'no-user-gesture-required' },
    ...(isMac ? {} : { icon: ICON })
  })
  closeOnCrash(win)
  // 確認ダイアログに加えた保険。Windows の画面共有・録画にこのウィンドウを写さない
  win.setContentProtection(true)
  win.once('ready-to-show', () => win.show())
  return win
}

async function confirmCalibration() {
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    title: 'カメラ映像の表示確認',
    message: 'キャリブレーション中はWebカメラの実際の映像（生身）が画面に表示されます。',
    detail: isMac
      ? 'Discord等で画面共有・配信されていないことを確認しましたか？\nmacOS では画面共有アプリによってこのウィンドウが自動除外されない場合があります。'
      : 'Discord等で画面共有・配信されていないことを確認しましたか？',
    buttons: ['キャンセル', '確認して開く'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }
  const parent = getWindow('control')
  const { response } = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options))
  // 確認の間に席を離れていたら開かない
  return response === 1 && !lifecycle.quitting && isPresent()
}

/** 生身の映像を出す唯一の入口。毎回、明示的な確認を必須にする */
export async function openCalibration(): Promise<boolean> {
  const existing = getWindow('calibration')
  if (existing) {
    existing.focus()
    syncActivationPolicy()
    return true
  }
  if (confirming) return false
  confirming = true
  try {
    if (!(await confirmCalibration())) return false
  } finally {
    confirming = false
  }
  // 映像のウィンドウを作る前にアバターを隠す
  relaying = false
  runtime.calibrating = true
  sync()
  createCalibration().on('closed', () => {
    relaying = false
    runtime.calibrating = false
    sync()
  })
  syncActivationPolicy()
  return true
}

export const closeCalibration = () => getWindow('calibration')?.close()

export function setRelay(active: unknown) {
  const next = active === true && runtime.calibrating
  if (next === relaying) return
  relaying = next
  sync()
}

/** 認識した点を調整画面に渡す。映像は、中継しているときだけ一緒に渡す */
export function onPreview(value: unknown) {
  if (!runtime.calibrating) return
  const points = parsePreview(value)
  if (!points) return
  if (!relaying && points.image) delete points.image
  emit('preview', points)
}
