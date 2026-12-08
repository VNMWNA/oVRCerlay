import {
  app, dialog, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, powerSaveBlocker, screen, Tray, type BrowserWindow
} from 'electron'
import { readFile, stat } from 'node:fs/promises'
import { extname, isAbsolute, join } from 'node:path'
import { averageNeutral } from '../shared/motion.ts'
import {
  DEFAULT_SETTINGS, EXPRESSIONS, mergeSettings, SHORTCUT_ACTIONS, type ShortcutAction
} from '../shared/settings.ts'
import type { AppState, InvokeMap, MotionFrame, Role, RuntimeState, SendMap, TrackerCommand } from '../shared/types.ts'
import { installSecurity, prepareSecurity } from './security.ts'
import { Store } from './store.ts'
import {
  createCalibration, createControl, createOverlay, createTracker, emit, getWindow, resolveBounds, roleOf
} from './windows.ts'

prepareSecurity()
if (!app.requestSingleInstanceLock()) app.exit()

const isMac = process.platform === 'darwin'
const ICON = join(import.meta.dirname, '../../resources/icon.png')
const TRAY_TEMPLATE = join(import.meta.dirname, '../../resources/trayTemplate.png')
const store = new Store()
const runtime: Omit<RuntimeState, 'neutral'> = {
  calibrating: false,
  rendering: false,
  expression: '',
  avatar: { state: 'none', name: '', version: '', error: '', expressions: [], browSupport: false, prop: '' },
  tracker: {
    camera: 'off', mic: 'off', cameraError: '', micError: '', faceDetected: false, fps: 0, inferenceMs: 0, micLevel: 0
  },
  devices: { cameras: [], mics: [] },
  neutralState: 'idle',
  failedShortcuts: []
}
let tray: Tray
let quitting = false
let trackerReady = false
let shortcutsSuspended = false
let activationPolicy: 'regular' | 'accessory' | null = null
let appNapBlocker: number | null = null
/** PC のロック中・スリープ中 */
const away = { locked: false, suspended: false }

const getState = (): AppState => ({ settings: store.settings, runtime: { ...runtime, neutral: store.neutral } })

/** コントロールやキャリブレーションがある間だけ Dock に出す */
function syncActivationPolicy() {
  if (!isMac) return
  const next = getWindow('control') || getWindow('calibration') ? 'regular' : 'accessory'
  if (next === activationPolicy) return
  activationPolicy = next
  app.setActivationPolicy(next)
}

/** カメラ/マイクの使用中は App Nap で止めない */
function updatePowerSaveBlocker(active: boolean) {
  if (!isMac) return
  if (active && appNapBlocker === null) {
    appNapBlocker = powerSaveBlocker.start('prevent-app-suspension')
  } else if (!active && appNapBlocker !== null) {
    powerSaveBlocker.stop(appNapBlocker)
    appNapBlocker = null
  }
}

function macMenuTemplate(recording: boolean): Electron.MenuItemConstructorOptions[] {
  // 録音中は Cmd+Q などをメニューに残さない。キー入力そのものはレンダラーへ届く
  const quit: Electron.MenuItemConstructorOptions = recording
    ? { label: 'oVRCerlay を終了', click: () => app.quit() }
    : { role: 'quit' }
  const appMenu: Electron.MenuItemConstructorOptions = {
    label: app.name,
    submenu: [
      { role: 'about' },
      { type: 'separator' },
      { label: 'コントロールパネルを開く', click: openControl },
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

function installApplicationMenu() {
  if (isMac) Menu.setApplicationMenu(Menu.buildFromTemplate(macMenuTemplate(shortcutsSuspended)))
}

function setShortcutsSuspended(suspended: boolean) {
  shortcutsSuspended = suspended
  if (suspended) globalShortcut.unregisterAll()
  else registerShortcuts()
  installApplicationMenu()
}

// ---- 状態の反映 -------------------------------------------------------------

/** 設定と状態から、ウィンドウ・トラッキング・トレイのあるべき姿を決めて全体に配る */
function sync() {
  if (quitting) return
  const { overlay: o, tracking, lipsync, app: appSettings } = store.settings
  const present = !away.locked && !away.suspended
  const hasAvatar = runtime.avatar.state === 'ready' || runtime.avatar.state === 'loading'
  // キャリブレーション中はアバターを必ず隠す。アバター未選択の案内枠は、操作パネルが開いている間だけ出す
  runtime.rendering = o.visible && !runtime.calibrating && present && (hasAvatar || Boolean(getWindow('control')))

  const overlay = getWindow('overlay')
  if (overlay) {
    overlay.setIgnoreMouseEvents(o.locked)
    if (isMac) overlay.setFocusable(!o.locked)
    if (overlay.isAlwaysOnTop() !== o.alwaysOnTop) {
      overlay.setAlwaysOnTop(o.alwaysOnTop, 'screen-saver')
      if (isMac) {
        overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: o.alwaysOnTop, skipTransformProcessType: true })
      }
    }
    if (runtime.rendering && !overlay.isVisible()) overlay.showInactive()
    if (!runtime.rendering && overlay.isVisible()) overlay.hide()
  }
  getWindow('control')?.setContentProtection(appSettings.hidePanelFromCapture)

  // 表示していない間はカメラもマイクも止める
  const active = runtime.rendering || (runtime.calibrating && present)
  const command: TrackerCommand = {
    camera: active && (tracking.cameraEnabled || runtime.calibrating),
    mic: active && lipsync.micEnabled,
    preview: runtime.calibrating
  }
  updatePowerSaveBlocker(command.camera || command.mic)
  if (!getWindow('tracker') && (command.camera || command.mic || getWindow('control'))) {
    trackerReady = false
    const win = createTracker()
    win.webContents.on('render-process-gone', () => {
      win.destroy()
      setTimeout(sync, 1000)
    })
  }

  emit(['overlay', 'control', 'tracker', 'calibration'], 'state', getState())
  if (trackerReady) emit(['tracker'], 'tracker:command', command)
  syncActivationPolicy()
  updateTray()
}

function patchSettings(patch: unknown) {
  const before = store.settings
  const next = mergeSettings(before, patch)
  const a = before.overlay
  const b = next.overlay
  // サイズだけ変わったときは足元の中央を固定して拡縮する
  if (a.width !== b.width || a.height !== b.height) {
    const from = resolveBounds(a)
    if (a.x === b.x) b.x = Math.round(from.x + (from.width - b.width) / 2)
    if (a.y === b.y) b.y = from.y + from.height - b.height
  }
  store.settings = next
  if (a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height) {
    getWindow('overlay')?.setBounds(resolveBounds(b))
  }
  if (SHORTCUT_ACTIONS.some((k) => before.shortcuts[k] !== next.shortcuts[k])) registerShortcuts()
  store.saveSoon()
  sync()
}

const toggleLock = () => patchSettings({ overlay: { locked: !store.settings.overlay.locked } })
const toggleVisible = () => patchSettings({ overlay: { visible: !store.settings.overlay.visible } })
const toggleProp = () => patchSettings({ avatar: { prop: !store.settings.avatar.prop } })

function toggleExpression(name: string) {
  runtime.expression = name === 'neutral' || runtime.expression === name ? '' : name
  sync()
}

// ---- 基準姿勢 ---------------------------------------------------------------

const NEUTRAL_FRAMES = 20
let neutralSamples: MotionFrame[] = []
let neutralTimer: NodeJS.Timeout | undefined

function startNeutral() {
  clearTimeout(neutralTimer)
  neutralSamples = []
  runtime.neutralState = runtime.tracker.camera === 'on' ? 'collecting' : 'failed'
  if (runtime.neutralState === 'collecting') neutralTimer = setTimeout(finishNeutral, 4000)
  sync()
}

function finishNeutral() {
  clearTimeout(neutralTimer)
  const neutral = averageNeutral(neutralSamples)
  neutralSamples = []
  runtime.neutralState = neutral ? 'idle' : 'failed'
  if (neutral) {
    store.neutral = neutral
    store.saveSoon()
  }
  sync()
}

function onMotion(frame: MotionFrame) {
  emit(['overlay', 'calibration'], 'motion', frame)
  if (!frame.face) return
  if (runtime.neutralState === 'collecting') {
    neutralSamples.push(frame)
    if (neutralSamples.length >= NEUTRAL_FRAMES) finishNeutral()
  } else if (!store.neutral && runtime.tracker.camera === 'on') {
    // 初回は顔が映った時点の姿勢を仮の基準にする
    startNeutral()
  }
}

// ---- VRM --------------------------------------------------------------------

/** 読み込みに成功するまで設定には保存しない */
let vrmCandidate = ''

function avatarError(error: string) {
  runtime.avatar = { ...runtime.avatar, state: 'error', error }
  sync()
}

async function openVrm(path: string) {
  if (!isAbsolute(path) || extname(path).toLowerCase() !== '.vrm') return avatarError('.vrm ファイルを選んでください')
  if (!(await stat(path).catch(() => null))?.isFile()) return avatarError(`ファイルが見つかりません: ${path}`)
  vrmCandidate = path
  emit(['overlay'], 'vrm:changed', null)
}

async function readVrm(): Promise<ArrayBuffer | null> {
  if (!vrmCandidate) return null
  const data = await readFile(vrmCandidate).catch(() => null)
  if (!data) throw new Error(`ファイルを読み込めません: ${vrmCandidate}`)
  if (data.toString('latin1', 0, 4) !== 'glTF') throw new Error('VRM ファイルではないか、壊れています')
  return new Uint8Array(data).buffer
}

async function chooseVrm() {
  const options: Electron.OpenDialogOptions = {
    title: 'VRM ファイルを選択',
    filters: [{ name: 'VRM アバター', extensions: ['vrm'] }],
    properties: ['openFile'],
    ...(store.settings.vrmPath && { defaultPath: store.settings.vrmPath })
  }
  const parent = getWindow('control')
  const result = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options))
  if (result.filePaths[0]) await openVrm(result.filePaths[0])
}

// ---- キャリブレーション ------------------------------------------------------

let confirming = false

/** 生身の映像を出す唯一の入口。毎回、明示的な確認を必須にする */
async function openCalibration(): Promise<boolean> {
  const existing = getWindow('calibration')
  if (existing) {
    existing.focus()
    syncActivationPolicy()
    return true
  }
  if (confirming) return false
  confirming = true
  try {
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
    if (response !== 1 || quitting) return false
  } finally {
    confirming = false
  }
  // 映像のウィンドウを作る前にアバターを隠す
  runtime.calibrating = true
  sync()
  createCalibration(ICON).on('closed', () => {
    runtime.calibrating = false
    sync()
  })
  syncActivationPolicy()
  return true
}

// ---- コントロールパネル・トレイ・ショートカット --------------------------------

function openControl() {
  const existing = getWindow('control')
  if (existing) {
    syncActivationPolicy()
    if (isMac) app.focus({ steal: true })
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return
  }
  createControl(ICON).on('closed', () => {
    if (quitting) return
    // ショートカット入力中に閉じられても、停止したままにしない
    if (shortcutsSuspended) setShortcutsSuspended(false)
    else registerShortcuts()
    sync()
  })
  syncActivationPolicy()
  if (isMac) app.focus({ steal: true })
  sync()
}

let trayKey = ''
function updateTray() {
  const { locked, visible } = store.settings.overlay
  const key = `${locked}/${visible}/${runtime.calibrating}`
  if (key === trayKey) return
  trayKey = key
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

function runAction(action: ShortcutAction) {
  if (action === 'toggleLock') toggleLock()
  else if (action === 'toggleVisible') toggleVisible()
  else if (action === 'toggleProp') toggleProp()
  else if (action === 'resetNeutral') startNeutral()
  else toggleExpression(action.slice('expression:'.length))
}

function registerShortcuts() {
  globalShortcut.unregisterAll()
  const used = new Set<string>()
  runtime.failedShortcuts = SHORTCUT_ACTIONS.filter((action) => {
    const key = store.settings.shortcuts[action]
    if (!key) return false
    if (used.has(key)) return true
    used.add(key)
    try {
      return !globalShortcut.register(key, () => runAction(action))
    } catch {
      return true
    }
  })
}

// ---- IPC --------------------------------------------------------------------

function handle<K extends keyof InvokeMap>(
  channel: K,
  roles: Role[],
  fn: (...args: Parameters<InvokeMap[K]>) => ReturnType<InvokeMap[K]> | Promise<ReturnType<InvokeMap[K]>>
) {
  ipcMain.handle(channel, (event, ...args) => {
    const role = roleOf(event.sender)
    if (!role || !roles.includes(role)) throw new Error(`${channel} は許可されていません`)
    return fn(...(args as Parameters<InvokeMap[K]>))
  })
}

function listen<K extends keyof SendMap>(channel: K, role: Role, fn: (...args: Parameters<SendMap[K]>) => void) {
  ipcMain.on(channel, (event, ...args) => {
    if (roleOf(event.sender) === role) fn(...(args as Parameters<SendMap[K]>))
  })
}

function registerIpc() {
  handle('state:get', ['overlay', 'control', 'tracker', 'calibration'], getState)
  handle('settings:patch', ['control', 'calibration'], patchSettings)
  handle('settings:reset', ['control', 'calibration'], (section) => {
    if (section === 'position') {
      const { width, height } = DEFAULT_SETTINGS.overlay
      patchSettings({ overlay: resolveBounds({ x: null, y: null, width, height }) })
    } else if (section === 'sensitivity') {
      patchSettings({ sensitivity: DEFAULT_SETTINGS.sensitivity, smoothing: DEFAULT_SETTINGS.smoothing })
    } else if (section === 'view' || section === 'shortcuts') {
      patchSettings({ [section]: DEFAULT_SETTINGS[section] })
    }
  })
  handle('vrm:choose', ['control'], chooseVrm)
  handle('vrm:open', ['control', 'overlay'], (path) => openVrm(String(path)))
  handle('vrm:read', ['overlay'], readVrm)
  handle('calibration:open', ['control'], openCalibration)
  handle('calibration:close', ['calibration'], () => getWindow('calibration')?.close())
  handle('neutral:reset', ['control', 'calibration'], startNeutral)
  handle('expression:toggle', ['control'], (name) => {
    const known = (EXPRESSIONS as readonly string[]).includes(name) || runtime.avatar.expressions.includes(name)
    if (known) toggleExpression(name)
  })
  handle('shortcuts:suspend', ['control'], (suspended) => {
    setShortcutsSuspended(suspended)
    sync()
  })

  let drag: { cursor: Electron.Point; bounds: Electron.Rectangle } | null = null
  let zoom: { width: number; height: number; time: number } | null = null
  listen('overlay:drag', 'overlay', (phase) => {
    const win = getWindow('overlay')
    if (!win || store.settings.overlay.locked) return void (drag = null)
    const cursor = screen.getCursorScreenPoint()
    if (phase === 'start') drag = { cursor, bounds: resolveBounds(store.settings.overlay) }
    if (!drag) return
    const x = Math.round(drag.bounds.x + cursor.x - drag.cursor.x)
    const y = Math.round(drag.bounds.y + cursor.y - drag.cursor.y)
    // 拡大率の違う画面をまたいでも大きさが変わらないよう、毎回サイズも指定する
    win.setBounds({ ...drag.bounds, x, y })
    if (phase === 'end') {
      drag = null
      // macOS のメニューバーなどでクランプされた後の、実際の位置を保存する
      const actual = win.getBounds()
      patchSettings({ overlay: { x: actual.x, y: actual.y } })
    }
  })
  listen('overlay:zoom', 'overlay', (factor) => {
    const { locked, width, height } = store.settings.overlay
    if (locked || drag || !Number.isFinite(factor)) return
    const now = Date.now()
    // macOS のトラックパッドでは 1 回の変化が 1px 未満のことがあるため、連続ズーム中は小数の大きさを保つ
    const current =
      zoom && now - zoom.time < 400 && Math.round(zoom.width) === width && Math.round(zoom.height) === height
        ? zoom
        : { width, height, time: now }
    // 縦横比を保てる範囲に収める
    const f = Math.min(
      Math.max(factor, 120 / current.width, 160 / current.height),
      3840 / current.width,
      3840 / current.height
    )
    zoom = { width: current.width * f, height: current.height * f, time: now }
    const nextWidth = Math.round(zoom.width)
    const nextHeight = Math.round(zoom.height)
    if (nextWidth !== width || nextHeight !== height) patchSettings({ overlay: { width: nextWidth, height: nextHeight } })
  })
  listen('overlay:toggleFrame', 'overlay', () => {
    const { locked, frame } = store.settings.overlay
    if (!locked) patchSettings({ overlay: { frame: !frame } })
  })
  listen('avatar:status', 'overlay', (status) => {
    if (status.state === 'ready') {
      runtime.expression = ''
      store.settings = mergeSettings(store.settings, { vrmPath: vrmCandidate })
      store.saveSoon()
    }
    if (status.state === 'error') vrmCandidate = store.settings.vrmPath
    runtime.avatar = status
    sync()
  })

  listen('tracker:ready', 'tracker', () => {
    trackerReady = true
    sync()
  })
  listen('tracker:status', 'tracker', (status) => {
    runtime.tracker = status
    emit(['control', 'calibration'], 'state', getState())
  })
  listen('tracker:devices', 'tracker', (devices) => {
    runtime.devices = devices
    emit(['control', 'calibration'], 'state', getState())
  })
  listen('tracker:motion', 'tracker', onMotion)
  listen('tracker:mic', 'tracker', (frame) => emit(['overlay'], 'mic', frame))
  listen('tracker:preview', 'tracker', (points) => emit(['calibration'], 'preview', points))
}

// ---- 起動・終了 ---------------------------------------------------------------

function startOverlay() {
  const win: BrowserWindow = createOverlay(store.settings)
  // macOS で調整中にフォーカスを持った状態で Cmd+W を押してもオーバーレイ自体が閉じないようにする
  win.on('close', (e) => {
    if (!quitting) e.preventDefault()
  })
  win.webContents.on('render-process-gone', () => {
    if (quitting) return
    // GPU ドライバの再起動などで描画プロセスが落ちたら作り直す
    win.destroy()
    setTimeout(() => {
      startOverlay()
      sync()
    }, 1000)
  })
}

let pendingOpenFile = ''
app.on('open-file', (event, filePath) => {
  event.preventDefault()
  if (app.isReady()) void openVrm(filePath)
  else pendingOpenFile = filePath
})
app.on('second-instance', () => {
  if (app.isReady()) openControl()
})
app.on('activate', () => {
  if (app.isReady()) openControl()
})
// トレイに常駐するため、ウィンドウがなくなっても終了しない
app.on('window-all-closed', () => {})
app.on('before-quit', () => {
  quitting = true
  if (appNapBlocker !== null) {
    powerSaveBlocker.stop(appNapBlocker)
    appNapBlocker = null
  }
  store.flush()
})
app.on('will-quit', () => globalShortcut.unregisterAll())

void app.whenReady().then(() => {
  if (process.platform === 'win32') app.setAppUserModelId('com.vnmwna.ovrcerlay')
  installApplicationMenu()
  store.load()
  vrmCandidate = store.settings.vrmPath
  installSecurity(roleOf)
  registerIpc()

  const trayImage = isMac
    ? nativeImage.createFromPath(TRAY_TEMPLATE)
    : nativeImage.createFromPath(ICON).resize({ width: 32, height: 32, quality: 'best' })
  if (isMac) trayImage.setTemplateImage(true)
  tray = new Tray(trayImage)
  if (!isMac) tray.on('double-click', openControl)

  registerShortcuts()
  startOverlay()
  if (store.settings.app.openPanelOnStart || !store.settings.vrmPath) openControl()
  if (pendingOpenFile) {
    const file = pendingOpenFile
    pendingOpenFile = ''
    void openVrm(file)
  }
  sync()

  const setAway = (patch: Partial<typeof away>) => () => {
    Object.assign(away, patch)
    // 離席中に映像が出たままにしない
    if (away.locked || away.suspended) getWindow('calibration')?.close()
    sync()
  }
  powerMonitor.on('lock-screen', setAway({ locked: true }))
  powerMonitor.on('unlock-screen', setAway({ locked: false }))
  powerMonitor.on('suspend', setAway({ suspended: true }))
  powerMonitor.on('resume', setAway({ suspended: false }))

  const fitOverlayToDisplays = () => getWindow('overlay')?.setBounds(resolveBounds(store.settings.overlay))
  screen.on('display-removed', fitOverlayToDisplays)
  screen.on('display-metrics-changed', fitOverlayToDisplays)
})
