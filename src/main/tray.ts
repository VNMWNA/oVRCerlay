import { app, Menu, nativeImage, Tray } from 'electron'
import { toggleLock, toggleVisible } from './actions.ts'
import { runtime, store } from './app-state.ts'
import { openControl } from './control.ts'
import { ICON, TRAY_TEMPLATE } from './paths.ts'
import { isMac } from './platform.ts'
import { startNeutral } from './tracking/neutral.ts'

let tray: Tray
let shown = ''

export function createTray() {
  const image = isMac
    ? nativeImage.createFromPath(TRAY_TEMPLATE)
    : nativeImage.createFromPath(ICON).resize({ width: 32, height: 32, quality: 'best' })
  if (isMac) image.setTemplateImage(true)
  tray = new Tray(image)
  if (!isMac) tray.on('double-click', openControl)
}

export function updateTray() {
  const { locked, visible } = store.settings.overlay
  const key = `${locked}/${visible}/${runtime.calibrating}`
  if (key === shown) return
  shown = key
  tray.setToolTip(`oVRCerlay${runtime.calibrating ? '（キャリブレーション中）' : visible ? '' : '（非表示）'}`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'コントロールパネルを開く', click: openControl },
      { type: 'separator' },
      { label: '位置をロック（クリック貫通）', type: 'checkbox', checked: locked, click: toggleLock },
      { label: 'アバターを表示', type: 'checkbox', checked: visible, click: toggleVisible },
      { label: '基準姿勢をリセット', click: startNeutral },
      { type: 'separator' },
      { label: 'アプリ終了', click: () => app.quit() }
    ])
  )
}
