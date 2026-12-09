// 起動と終了。機能ごとの処理は各ファイルにあり、全体への反映は sync.ts にまとめてある
import { app, globalShortcut } from 'electron'
import { lifecycle, setApply, store, sync } from './app-state.ts'
import { initVrm, openVrm } from './avatar/avatar.ts'
import { openControl } from './control.ts'
import { registerIpc } from './ipc.ts'
import { installApplicationMenu } from './menu.ts'
import { obsServer } from './obs/service.ts'
import { installOverlay } from './overlay/window.ts'
import { isWindows } from './platform.ts'
import { keepAwake, watchPresence } from './power.ts'
import { installSecurity, prepareSecurity } from './security.ts'
import { ensureSecrets } from './settings/patch.ts'
import { installShortcuts } from './shortcuts.ts'
import { applyState } from './sync.ts'
import { iphoneReceiver } from './tracking/iphone.ts'
import { cancelNeutral } from './tracking/neutral.ts'
import { watchTrackingSource } from './tracking/source.ts'
import { createTray } from './tray.ts'
import { roleOf } from './windows.ts'

prepareSecurity()
if (!app.requestSingleInstanceLock()) app.exit()
setApply(applyState)

/** Unity の書き出しツールなどから、起動時の引数で渡された VRM */
const vrmArgument = (argv: string[]) => argv.slice(1).find((a) => /\.vrm$/i.test(a) && !a.startsWith('-'))

let pendingOpenFile = ''
app.on('open-file', (event, filePath) => {
  event.preventDefault()
  if (!app.isReady()) return void (pendingOpenFile = filePath)
  openVrm(filePath)
  // 開けなかったときの理由が見えるようにする
  openControl()
})
app.on('second-instance', (_event, argv) => {
  if (!app.isReady()) return
  const path = vrmArgument(argv)
  if (path) openVrm(path)
  openControl()
})
app.on('activate', () => {
  if (app.isReady()) openControl()
})
// トレイに常駐するため、ウィンドウがなくなっても終了しない
app.on('window-all-closed', () => {})
app.on('before-quit', () => {
  lifecycle.quitting = true
  cancelNeutral()
  iphoneReceiver.stop()
  obsServer.stop()
  keepAwake(false)
  store.flush()
})
app.on('will-quit', () => globalShortcut.unregisterAll())

void app.whenReady().then(() => {
  if (isWindows) app.setAppUserModelId('com.vnmwna.ovrcerlay')
  installApplicationMenu(openControl)
  store.load()
  ensureSecrets()
  const given = pendingOpenFile || vrmArgument(process.argv)
  pendingOpenFile = ''
  initVrm(given)
  installSecurity(roleOf)
  registerIpc()
  createTray()
  watchTrackingSource()
  installShortcuts()
  installOverlay()
  if (store.settings.app.openPanelOnStart || !store.settings.vrmPath || given) openControl()
  sync()
  watchPresence()
})
