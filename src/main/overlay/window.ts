import { screen } from 'electron'
import { lifecycle, runtime, store, sync } from '../app-state.ts'
import { isMac, isWindows } from '../platform.ts'
import { recovery } from '../recovery.ts'
import { onSettingsChange } from '../settings/patch.ts'
import { createWindow, getWindow } from '../windows.ts'
import { placement, resolveBounds } from './placement.ts'

function createOverlay() {
  const { overlay } = store.settings
  const win = createWindow('overlay', {
    ...resolveBounds(overlay),
    title: 'oVRCerlay Avatar',
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // ゲームからフォーカスを奪わない。macOS は調整中だけ Finder からの D&D を受けられるよう許可する
    focusable: isMac ? !overlay.locked : false,
    ...(isMac
      ? { acceptFirstMouse: true, hiddenInMissionControl: true, enableLargerThanScreen: true, roundedCorners: false }
      : {})
  })
  if (isMac) {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: overlay.alwaysOnTop, skipTransformProcessType: true })
  }
  return win
}

function startOverlay() {
  placement.drag = null
  const win = createOverlay()
  // macOS で調整中にフォーカスを持った状態で Cmd+W を押してもオーバーレイ自体が閉じないようにする
  win.on('close', (e) => {
    if (!lifecycle.quitting) e.preventDefault()
  })
  win.webContents.on('render-process-gone', recoverOverlay)
  sync()
}

/** GPU ドライバの再起動などで描画が止まったら作り直す */
export const recoverOverlay = recovery('overlay', startOverlay, () => {
  runtime.avatar = { ...runtime.avatar, state: 'error', error: '描画が繰り返し停止しました。アプリを再起動してください' }
})

/** ロック・最前面・表示の状態を、ウィンドウに反映する */
export function applyOverlay() {
  const win = getWindow('overlay')
  if (!win) return
  const { locked, alwaysOnTop } = store.settings.overlay
  win.setIgnoreMouseEvents(locked)
  if (isMac) win.setFocusable(!locked)
  if (win.isAlwaysOnTop() !== alwaysOnTop) {
    win.setAlwaysOnTop(alwaysOnTop, 'screen-saver')
    if (isMac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: alwaysOnTop, skipTransformProcessType: true })
  }
  if (runtime.rendering && !win.isVisible()) {
    win.showInactive()
    // 取り残された重なり順は、隠して出し直すだけでは戻らない
    if (isWindows && alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver')
  }
  if (!runtime.rendering && win.isVisible()) win.hide()
}

/** 画面の構成や拡大率が変わっても、見える位置に置き直す */
function fitOverlay() {
  if (!placement.drag) getWindow('overlay')?.setBounds(resolveBounds(store.settings.overlay))
}

/**
 * Windows では、最前面のウィンドウがまとめて普通のウィンドウの下に取り残されることがある。
 * そのときも isAlwaysOnTop() は true のままで気づけないので、定期的に置き直す
 */
function raiseOverlay() {
  const win = getWindow('overlay')
  if (!win || !runtime.rendering || !store.settings.overlay.alwaysOnTop) return
  // 枠の中を操作している間は待つ。そこで開いたメニューやタスクバーに被せない
  const { x, y } = screen.getCursorScreenPoint()
  const b = win.getBounds()
  if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) return
  win.setAlwaysOnTop(true, 'screen-saver')
}

export function installOverlay() {
  onSettingsChange(({ overlay: a }, { overlay: b }) => {
    if (a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height) {
      getWindow('overlay')?.setBounds(resolveBounds(b))
    }
  })
  screen.on('display-added', fitOverlay)
  screen.on('display-removed', fitOverlay)
  screen.on('display-metrics-changed', fitOverlay)
  if (isWindows) setInterval(raiseOverlay, 1000)
  startOverlay()
}
