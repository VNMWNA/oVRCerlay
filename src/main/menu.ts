import { app, Menu } from 'electron'
import { isMac } from './platform.ts'

let openControl = () => {}

function template(recording: boolean): Electron.MenuItemConstructorOptions[] {
  // 録音中は Cmd+Q などをメニューに残さない。キー入力そのものはレンダラーへ届く
  const quit: Electron.MenuItemConstructorOptions = recording
    ? { label: 'oVRCerlay を終了', click: () => app.quit() }
    : { role: 'quit' }
  const appMenu: Electron.MenuItemConstructorOptions = {
    label: app.name,
    submenu: [
      { role: 'about' },
      { type: 'separator' },
      { label: 'コントロールパネルを開く', click: () => openControl() },
      { type: 'separator' },
      quit
    ]
  }
  if (recording) return [appMenu]
  return [
    appMenu,
    { role: 'editMenu' },
    { label: 'ウィンドウ', submenu: [{ role: 'minimize' }, { role: 'close' }] }
  ]
}

/** macOS の画面上部のメニュー。ショートカットの入力待ち (recording) の間は、キーを奪う項目を外す */
export function updateApplicationMenu(recording: boolean) {
  if (isMac) Menu.setApplicationMenu(Menu.buildFromTemplate(template(recording)))
}

export function installApplicationMenu(open: () => void) {
  openControl = open
  updateApplicationMenu(false)
}
