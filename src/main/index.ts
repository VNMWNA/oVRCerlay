import {
  app, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, powerSaveBlocker, screen, Tray
} from 'electron'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { allows, INVOKE, SEND, type InvokeMap, type SendMap } from '../shared/channels.ts'
import { isRecord } from '../shared/guards.ts'
import type { MotionFrame } from '../shared/motion.ts'
import { averageNeutral } from '../shared/neutral.ts'
import { DEFAULT_SETTINGS, mergeSettings, scaleOverlay } from '../shared/settings.ts'
import { SHORTCUT_ACTIONS, type ShortcutAction } from '../shared/shortcuts.ts'
import type { AppState, RuntimeState, TrackerCommand, TrackerStatus, VrmFile } from '../shared/state.ts'
import { readVrm, vrmPathError } from './avatar/vrm-file.ts'
import { setupObsBrowserSource } from './obs/client.ts'
import { buildObsClientState, generateObsToken, OBS_OFF, ObsServer } from './obs/server.ts'
import { installSecurity, pageUrl, prepareSecurity } from './security.ts'
import { Store } from './store.ts'
import { generateIphonePin, IPHONE_OFF, IphoneReceiver } from './tracking/iphone-receiver.ts'
import { parseAvatarStatus, parseDevices, parseMic, parseMotion, parsePreview, parseTrackerStatus } from './validate.ts'
import {
  createCalibration, createControl, createOverlay, createTracker, emit, getWindow, resolveBounds, roleOf
} from './windows.ts'

prepareSecurity()
if (!app.requestSingleInstanceLock()) app.exit()

const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'
const ICON = join(import.meta.dirname, '../../resources/icon.png')
const TRAY_TEMPLATE = join(import.meta.dirname, '../../resources/trayTemplate.png')
const store = new Store()
const TRACKER_OFF: TrackerStatus = {
  camera: 'off', mic: 'off', cameraKey: '', cameraError: '', micError: '', faceDetected: false, fps: 0, inferenceMs: 0, micLevel: 0
}
const runtime: Omit<RuntimeState, 'neutral'> = {
  calibrating: false,
  rendering: false,
  expression: '',
  avatar: { loadId: 0, state: 'none', name: '', version: '', error: '', expressions: [], browSupport: false, prop: '' },
  tracker: TRACKER_OFF,
  iphone: IPHONE_OFF,
  obs: OBS_OFF,
  devices: { cameras: [], mics: [] },
  neutralState: 'idle',
  failedShortcuts: []
}
let tray: Tray
let quitting = false
let syncing = false
let trackerReady = false
let calibrationRelay = false
let shortcutsSuspended = false
let activationPolicy: 'regular' | 'accessory' | null = null
let appNapBlocker: number | null = null
/** 落ちたあと、作り直すまで true。続けて落ちたときは true のまま残る */
const down = { overlay: false, tracker: false }
/** ドラッグ中のオーバーレイ。x/y は今の位置 */
let drag: { cursor: Electron.Point; bounds: Electron.Rectangle; x: number; y: number } | null = null
/** PC のロック中・スリープ中 */
const away = { locked: false, suspended: false }

const getState = (): AppState => ({ settings: store.settings, runtime: { ...runtime, neutral: store.neutral } })

const isObsVisible = () =>
  store.settings.overlay.visible && !runtime.calibrating && !away.locked && !away.suspended

const hasTrackingFeed = () =>
  store.settings.tracking.source === 'iphone'
    ? runtime.iphone.state === 'connected'
    : runtime.tracker.camera === 'on'

function ensureSecrets() {
  const needsPin = !store.settings.tracking.iphonePin
  const needsToken = !store.settings.obs.token
  if (!needsPin && !needsToken) return
  store.settings = mergeSettings(store.settings, {
    ...(needsPin ? { tracking: { iphonePin: generateIphonePin() } } : {}),
    ...(needsToken ? { obs: { token: generateObsToken() } } : {})
  })
  store.saveSoon()
}

const iphoneReceiver = new IphoneReceiver({
  onMotion,
  onModeChange: (mode) => {
    // 起動中に切り替えた場合だけでなく、終了中にカメラが変わっていた場合も基準姿勢を取り直す
    if (store.neutral?.mode === mode) return
    cancelNeutral()
    if (store.neutral !== null) {
      store.neutral = null
      store.saveSoon()
    }
    if (!syncing) sync()
  },
  onStatus: (status) => {
    const wasConnected = runtime.iphone.state === 'connected'
    runtime.iphone = status
    if (wasConnected && status.state !== 'connected' && store.settings.tracking.source === 'iphone') {
      cancelNeutral()
    }
    if (!syncing) emit('state', getState(), ['control', 'calibration'])
  }
})

const obsServer = new ObsServer({
  getClientState: () => buildObsClientState(getState(), vrm.path ? vrm.id : 0, isObsVisible()),
  readVrm: readVrmForObs,
  onStatus: (status) => {
    const clientsChanged = runtime.obs.clients !== status.clients
    const stateChanged = runtime.obs.state !== status.state
    runtime.obs = status
    if (!syncing) {
      if (clientsChanged || stateChanged) sync()
      else emit('state', getState(), ['control', 'calibration'])
    }
  }
})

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

/** 落ちた画面を作り直す。続けて落ちるときは間隔を延ばし、5回でやめる */
function recovery(role: keyof typeof down, restart: () => void, giveUp: () => void) {
  let count = 0
  let last = 0
  return () => {
    if (quitting) return
    const now = Date.now()
    if (now - last > 120_000) count = 0
    last = now
    down[role] = true
    getWindow(role)?.destroy()
    if (count === 5) giveUp()
    else {
      setTimeout(() => {
        if (quitting) return
        down[role] = false
        restart()
      }, 1000 * 2 ** count++)
    }
    sync()
  }
}

// ---- 状態の反映 -------------------------------------------------------------

/** 設定と状態から、ウィンドウ・トラッキング・トレイのあるべき姿を決めて全体に配る */
function sync() {
  if (quitting) return
  syncing = true
  try {
    const { overlay: o, tracking, lipsync, performance, obs, app: appSettings } = store.settings
    const present = !away.locked && !away.suspended
    obsServer.sync({ enabled: obs.enabled, port: obs.port, token: obs.token })
    const obsActive = runtime.obs.state === 'running' && runtime.obs.clients > 0 && o.visible && !runtime.calibrating && present
    const hideDesktopForObs = obs.hideDesktopOverlay && obsActive
    const hasAvatar = runtime.avatar.state === 'ready' || runtime.avatar.state === 'loading' || Boolean(runtime.avatar.name)
    // キャリブレーション中はアバターを必ず隠す。アバター未選択の案内枠は、操作パネルが開いている間だけ出す
    runtime.rendering =
      o.visible && !runtime.calibrating && present && !down.overlay && !hideDesktopForObs && (hasAvatar || Boolean(getWindow('control')))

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
      if (runtime.rendering && !overlay.isVisible()) {
        overlay.showInactive()
        // 取り残された重なり順は、隠して出し直すだけでは戻らない
        if (isWindows && o.alwaysOnTop) overlay.setAlwaysOnTop(true, 'screen-saver')
      }
      if (!runtime.rendering && overlay.isVisible()) overlay.hide()
    }
    getWindow('control')?.setContentProtection(appSettings.hidePanelFromCapture)

    // 表示していない間はカメラも iPhone 受信もマイクも止める
    const active = runtime.rendering || obsActive || (runtime.calibrating && present)
    const wantIphone = active && !runtime.calibrating && tracking.source === 'iphone' && tracking.iphoneEnabled
    const command: TrackerCommand = {
      camera: active && ((tracking.source === 'camera' && tracking.cameraEnabled) || runtime.calibrating),
      mic: active && lipsync.micEnabled,
      preview: runtime.calibrating,
      previewImage: runtime.calibrating && calibrationRelay
    }
    iphoneReceiver.sync({
      active: wantIphone,
      port: tracking.iphonePort,
      pin: tracking.iphonePin,
      pose: tracking.pose,
      hands: tracking.hands,
      fps: performance.fps
    })
    updatePowerSaveBlocker(command.camera || command.mic || wantIphone)
    if (!command.camera && !wantIphone) cancelNeutral()
    if (!getWindow('tracker') && !down.tracker && (command.camera || command.mic || getWindow('control'))) {
      trackerReady = false
      createTracker().webContents.on('render-process-gone', trackerGone)
    }

    emit('state', getState())
    obsServer.broadcastState()
    if (trackerReady) emit('tracker:command', command)
    syncActivationPolicy()
    updateTray()
  } finally {
    syncing = false
  }
}

const recoverTracker = recovery('tracker', sync, () => {
  const error = '認識処理が繰り返し停止しました。アプリを再起動してください'
  runtime.tracker = { ...TRACKER_OFF, camera: 'error', mic: 'error', cameraError: error, micError: error }
})
function trackerGone() {
  trackerReady = false
  runtime.tracker = TRACKER_OFF
  recoverTracker()
}

function patchSettings(patch: unknown) {
  const before = store.settings
  // 読み込むファイルとペアリング用シークレットは専用ハンドラからしか変えられない
  const safePatch = isRecord(patch)
    ? {
        ...patch,
        vrmPath: before.vrmPath,
        ...(isRecord(patch.tracking) ? { tracking: { ...patch.tracking, iphonePin: before.tracking.iphonePin } } : {}),
        ...(isRecord(patch.obs) ? { obs: { ...patch.obs, token: before.obs.token } } : {})
      }
    : patch
  const next = mergeSettings(before, safePatch)
  const a = before.overlay
  const b = next.overlay
  // ドラッグの途中でロックや非表示になったら、その場で位置を確定する
  if (drag && (b.locked || !b.visible)) {
    b.x = drag.x
    b.y = drag.y
    drag = null
  }
  // サイズだけ変わったときは足元の中央を固定して拡縮する
  if (a.width !== b.width || a.height !== b.height) {
    const from = resolveBounds(a)
    if (a.x === b.x) b.x = Math.round(from.x + (from.width - b.width) / 2)
    if (a.y === b.y) b.y = from.y + from.height - b.height
  }
  store.settings = next
  // Webカメラと iPhone で表情の基準値が大きく異なるため、切替時は基準姿勢を取り直す
  if (before.tracking.source !== next.tracking.source) {
    cancelNeutral()
    store.neutral = null
    if (next.tracking.source === 'iphone') getWindow('calibration')?.close()
  }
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
  // アバターにない表情を出すと、見た目は変わらないのに、まばたきだけ止まるモデルがある
  if (name !== 'neutral' && !runtime.avatar.expressions.includes(name)) return
  runtime.expression = name === 'neutral' || runtime.expression === name ? '' : name
  sync()
}

// ---- 基準姿勢 ---------------------------------------------------------------

const NEUTRAL_FRAMES = 20
let neutralSamples: MotionFrame[] = []
let neutralTimer: NodeJS.Timeout | undefined
/** 自動設定に失敗したあと、次に試してよい時刻 */
let autoNeutralAt = 0

function startNeutral() {
  clearTimeout(neutralTimer)
  neutralSamples = []
  runtime.neutralState = hasTrackingFeed() ? 'collecting' : 'failed'
  if (runtime.neutralState === 'collecting') neutralTimer = setTimeout(finishNeutral, 4000)
  sync()
}

/** 途中でカメラが止まったら、失敗とは扱わずにやめる */
function cancelNeutral() {
  if (runtime.neutralState !== 'collecting') return
  clearTimeout(neutralTimer)
  neutralSamples = []
  runtime.neutralState = 'idle'
}

function finishNeutral() {
  clearTimeout(neutralTimer)
  const neutral = averageNeutral(neutralSamples)
  neutralSamples = []
  runtime.neutralState = neutral ? 'idle' : 'failed'
  if (!neutral) autoNeutralAt = Date.now() + 5000
  if (neutral) {
    const mode =
      store.settings.tracking.source === 'iphone'
        ? iphoneReceiver.currentMode || undefined
        : 'camera'
    store.neutral = mode ? { ...neutral, mode } : neutral
    store.saveSoon()
  }
  sync()
}

function onMotion(frame: MotionFrame) {
  if (runtime.rendering) emit('motion', frame)
  obsServer.broadcastMotion(frame)
  if (!frame.face) return
  if (runtime.neutralState === 'collecting') {
    neutralSamples.push(frame)
    if (neutralSamples.length >= NEUTRAL_FRAMES) finishNeutral()
  } else if (!store.neutral && hasTrackingFeed() && Date.now() > autoNeutralAt) {
    // 初回は顔が映った時点の姿勢を仮の基準にする
    startNeutral()
  }
}

// ---- VRM --------------------------------------------------------------------

/**
 * 読み込み中か、表示中のファイル。読み込みに成功するまで設定には保存しない。
 * OBS のページはアプリを再起動しても残るため、番号は前回の起動と重ならない値から始める
 */
let vrm = { id: Date.now(), path: '' }
/** オーバーレイに渡したファイル。続けて選ばれても、結果がどのファイルのものか分かるようにする */
const handedOver = new Map<number, string>()

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false

function avatarError(error: string) {
  runtime.avatar = { ...runtime.avatar, state: 'error', error }
  sync()
}

function openVrm(path: string) {
  const problem = vrmPathError(path) || (isFile(path) ? '' : `ファイルが見つかりません: ${path}`)
  if (problem) return avatarError(problem)
  vrm = { id: vrm.id + 1, path }
  emit('vrm:changed', null)
  obsServer.broadcastVrm(vrm.id)
}

/** Unity の書き出しツールなどから、起動時の引数で渡された VRM */
const vrmArgument = (argv: string[]) => argv.slice(1).find((a) => /\.vrm$/i.test(a) && !a.startsWith('-'))

async function readVrmForObs(): Promise<VrmFile> {
  const { id, path } = vrm
  if (!path) return { id: 0, data: null, error: '' }
  try {
    return { id, data: await readVrm(path), error: '' }
  } catch (error) {
    return { id, data: null, error: error instanceof Error ? error.message : String(error) }
  }
}

async function handOverVrm(): Promise<VrmFile> {
  const { id, path } = vrm
  if (!path) return { id, data: null, error: '' }
  handedOver.set(id, path)
  try {
    return { id, data: await readVrm(path), error: '' }
  } catch (error) {
    return { id, data: null, error: error instanceof Error ? error.message : String(error) }
  }
}

function onAvatarStatus(value: unknown) {
  const status = parseAvatarStatus(value)
  if (!status) return
  if (status.state === 'ready') {
    runtime.expression = ''
    const vrmPath = handedOver.get(status.loadId)
    if (vrmPath) store.settings = mergeSettings(store.settings, { vrmPath })
    store.saveSoon()
  }
  if (status.state === 'ready' || status.state === 'error') {
    for (const id of handedOver.keys()) if (id < status.loadId) handedOver.delete(id)
  }
  // 次に描画を作り直すときは、最後に成功したファイルを使う
  if (status.state === 'error' && status.loadId === vrm.id) vrm = { id: vrm.id + 1, path: store.settings.vrmPath }
  runtime.avatar = status
  sync()
}

let choosing = false

async function chooseVrm() {
  if (choosing) return
  choosing = true
  try {
    await showVrmDialog()
  } finally {
    choosing = false
  }
}

async function showVrmDialog() {
  const options: Electron.OpenDialogOptions = {
    title: 'VRM ファイルを選択',
    filters: [{ name: 'VRM アバター', extensions: ['vrm'] }],
    properties: ['openFile'],
    ...(store.settings.vrmPath && { defaultPath: store.settings.vrmPath })
  }
  const parent = getWindow('control')
  const result = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options))
  if (result.filePaths[0]) openVrm(result.filePaths[0])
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
    // 確認の間に席を離れていたら開かない
    if (response !== 1 || quitting || away.locked || away.suspended) return false
  } finally {
    confirming = false
  }
  // 映像のウィンドウを作る前にアバターを隠す
  calibrationRelay = false
  runtime.calibrating = true
  sync()
  createCalibration(ICON).on('closed', () => {
    calibrationRelay = false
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
    // Mac の設定を持ってきた場合など。Windows では Windows キーとして登録されてしまう
    if (!isMac && key.includes('Command')) return true
    used.add(key)
    try {
      return !globalShortcut.register(key, () => runAction(action))
    } catch {
      return true
    }
  })
}

// ---- IPC --------------------------------------------------------------------

/** 想定したページの、いちばん外側のフレームから届いたか */
function isTrusted(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, table: Parameters<typeof allows>[0], channel: string) {
  const role = roleOf(event.sender)
  const frame = event.senderFrame
  return role !== undefined && allows(table, channel, role) && frame !== null && frame.parent === null && frame.url === pageUrl(role)
}

function handle<K extends keyof InvokeMap>(
  channel: K,
  fn: (...args: Parameters<InvokeMap[K]>) => ReturnType<InvokeMap[K]> | Promise<ReturnType<InvokeMap[K]>>
) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrusted(event, INVOKE, channel)) throw new Error(`${channel} は許可されていません`)
    return fn(...(args as Parameters<InvokeMap[K]>))
  })
}

function listen<K extends keyof SendMap>(channel: K, fn: (...args: Parameters<SendMap[K]>) => void) {
  ipcMain.on(channel, (event, ...args) => {
    if (isTrusted(event, SEND, channel)) fn(...(args as Parameters<SendMap[K]>))
  })
}

function registerIpc() {
  handle('state:get', getState)
  handle('settings:patch', patchSettings)
  handle('settings:reset', (section) => {
    if (section === 'position') {
      const { width, height } = DEFAULT_SETTINGS.overlay
      patchSettings({ overlay: resolveBounds({ x: null, y: null, width, height }) })
    } else if (section === 'sensitivity') {
      patchSettings({ sensitivity: DEFAULT_SETTINGS.sensitivity, smoothing: DEFAULT_SETTINGS.smoothing })
    } else if (section === 'view' || section === 'shortcuts') {
      patchSettings({ [section]: DEFAULT_SETTINGS[section] })
    }
  })
  handle('vrm:choose', chooseVrm)
  handle('vrm:open', (path) => openVrm(String(path)))
  handle('vrm:read', handOverVrm)
  handle('calibration:open', openCalibration)
  handle('calibration:close', () => getWindow('calibration')?.close())
  handle('neutral:reset', startNeutral)
  handle('expression:toggle', toggleExpression)
  handle('shortcuts:suspend', (suspended) => {
    setShortcutsSuspended(suspended)
    sync()
  })
  handle('iphone:regeneratePin', () => {
    store.settings = mergeSettings(store.settings, { tracking: { iphonePin: generateIphonePin() } })
    store.saveSoon()
    sync()
  })
  handle('obs:regenerateToken', () => {
    store.settings = mergeSettings(store.settings, { obs: { token: generateObsToken() } })
    store.saveSoon()
    sync()
  })
  handle('obs:copyUrl', () => {
    if (!runtime.obs.url) return false
    clipboard.writeText(runtime.obs.url)
    return true
  })
  handle('obs:setup', async (request) => {
    const password = isRecord(request) && typeof request.password === 'string' ? request.password.slice(0, 512) : ''
    const { obs, performance } = store.settings
    return setupObsBrowserSource({
      wsPort: obs.wsPort,
      password,
      url: runtime.obs.url,
      width: obs.width,
      height: obs.height,
      fps: performance.fps
    })
  })

  let zoom: { width: number; height: number; time: number } | null = null
  listen('overlay:drag', (phase) => {
    const win = getWindow('overlay')
    if (!win || store.settings.overlay.locked) return void (drag = null)
    const cursor = screen.getCursorScreenPoint()
    if (phase === 'start') {
      const bounds = resolveBounds(store.settings.overlay)
      drag = { cursor, bounds, x: bounds.x, y: bounds.y }
    }
    if (!drag) return
    const x = (drag.x = Math.round(drag.bounds.x + cursor.x - drag.cursor.x))
    const y = (drag.y = Math.round(drag.bounds.y + cursor.y - drag.cursor.y))
    // 拡大率の違う画面をまたいでも大きさが変わらないよう、毎回サイズも指定する
    win.setBounds({ ...drag.bounds, x, y })
    if (phase === 'end') {
      drag = null
      // macOS のメニューバーなどでクランプされた後の、実際の位置を保存する
      const actual = win.getBounds()
      patchSettings({ overlay: { x: actual.x, y: actual.y } })
    }
  })
  listen('overlay:zoom', (factor) => {
    const { locked, width, height } = store.settings.overlay
    if (locked || drag || !Number.isFinite(factor)) return
    const now = Date.now()
    // macOS のトラックパッドでは 1 回の変化が 1px 未満のことがあるため、連続ズーム中は小数の大きさを保つ
    const current =
      zoom && now - zoom.time < 400 && Math.round(zoom.width) === width && Math.round(zoom.height) === height
        ? zoom
        : { width, height, time: now }
    const scaled = scaleOverlay(current, factor)
    zoom = { ...scaled, time: now }
    const nextWidth = Math.round(zoom.width)
    const nextHeight = Math.round(zoom.height)
    if (nextWidth !== width || nextHeight !== height) patchSettings({ overlay: { width: nextWidth, height: nextHeight } })
  })
  listen('overlay:lock', () => patchSettings({ overlay: { locked: true } }))
  listen('overlay:lost', recoverOverlay)
  listen('avatar:status', onAvatarStatus)

  listen('tracker:ready', () => {
    trackerReady = true
    sync()
  })
  listen('tracker:status', (value) => {
    const status = parseTrackerStatus(value)
    if (!status) return
    runtime.tracker = status
    emit('state', getState(), ['control', 'calibration'])
  })
  listen('tracker:devices', (value) => {
    const devices = parseDevices(value)
    if (!devices) return
    runtime.devices = devices
    emit('state', getState(), ['control', 'calibration'])
  })
  listen('tracker:motion', (value) => {
    const frame = parseMotion(value)
    if (frame) onMotion(frame)
  })
  listen('tracker:mic', (value) => {
    const frame = parseMic(value)
    if (frame) {
      if (runtime.rendering) emit('mic', frame)
      obsServer.broadcastMic(frame)
    }
  })
  listen('tracker:preview', (value) => {
    if (!runtime.calibrating) return
    const points = parsePreview(value)
    if (!points) return
    if (!calibrationRelay && points.image) delete points.image
    emit('preview', points)
  })
  listen('calibration:relay', (active) => {
    const next = active === true && runtime.calibrating
    if (next === calibrationRelay) return
    calibrationRelay = next
    sync()
  })
}

// ---- 起動・終了 ---------------------------------------------------------------

function startOverlay() {
  drag = null
  const win = createOverlay(store.settings)
  // macOS で調整中にフォーカスを持った状態で Cmd+W を押してもオーバーレイ自体が閉じないようにする
  win.on('close', (e) => {
    if (!quitting) e.preventDefault()
  })
  win.webContents.on('render-process-gone', recoverOverlay)
  sync()
}
/** GPU ドライバの再起動などで描画が止まったら作り直す */
const recoverOverlay = recovery('overlay', startOverlay, () => {
  runtime.avatar = { ...runtime.avatar, state: 'error', error: '描画が繰り返し停止しました。アプリを再起動してください' }
})

/** 画面の構成や拡大率が変わっても、見える位置に置き直す */
function fitOverlay() {
  if (!drag) getWindow('overlay')?.setBounds(resolveBounds(store.settings.overlay))
}

/**
 * Windows では、最前面のウィンドウがまとめて普通のウィンドウの下に取り残されることがある。
 * そのときも isAlwaysOnTop() は true のままで気づけないので、定期的に置き直す
 */
function raiseOverlay() {
  const overlay = getWindow('overlay')
  if (!overlay || !runtime.rendering || !store.settings.overlay.alwaysOnTop) return
  // 枠の中を操作している間は待つ。そこで開いたメニューやタスクバーに被せない
  const { x, y } = screen.getCursorScreenPoint()
  const b = overlay.getBounds()
  if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) return
  overlay.setAlwaysOnTop(true, 'screen-saver')
}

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
  quitting = true
  clearTimeout(neutralTimer)
  iphoneReceiver.stop()
  obsServer.stop()
  if (appNapBlocker !== null) {
    powerSaveBlocker.stop(appNapBlocker)
    appNapBlocker = null
  }
  store.flush()
})
app.on('will-quit', () => globalShortcut.unregisterAll())

void app.whenReady().then(() => {
  if (isWindows) app.setAppUserModelId('com.vnmwna.ovrcerlay')
  installApplicationMenu()
  store.load()
  ensureSecrets()
  const given = pendingOpenFile || vrmArgument(process.argv)
  pendingOpenFile = ''
  // 渡されたファイルが使えなければ、いつものアバターを出す
  vrm.path = given && !vrmPathError(given) && isFile(given) ? given : store.settings.vrmPath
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
  if (store.settings.app.openPanelOnStart || !store.settings.vrmPath || given) openControl()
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

  screen.on('display-added', fitOverlay)
  screen.on('display-removed', fitOverlay)
  screen.on('display-metrics-changed', fitOverlay)
  if (isWindows) setInterval(raiseOverlay, 1000)
})
