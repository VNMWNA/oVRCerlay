import {
  app, dialog, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, screen, Tray
} from 'electron'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { allows, INVOKE, SEND } from '../shared/channels.ts'
import { averageNeutral } from '../shared/motion.ts'
import {
  DEFAULT_SETTINGS, isRecord, mergeSettings, scaleOverlay, SHORTCUT_ACTIONS, type ShortcutAction
} from '../shared/settings.ts'
import type {
  AppState, InvokeMap, MotionFrame, RuntimeState, SendMap, TrackerCommand, TrackerStatus, VrmFile
} from '../shared/types.ts'
import { installSecurity, pageUrl, prepareSecurity } from './security.ts'
import { Store } from './store.ts'
import { parseAvatarStatus, parseDevices, parseMic, parseMotion, parsePreview, parseTrackerStatus } from './validate.ts'
import { readVrm, vrmPathError } from './vrm.ts'
import {
  createCalibration, createControl, createOverlay, createTracker, emit, getWindow, resolveBounds, roleOf
} from './windows.ts'

prepareSecurity()
if (!app.requestSingleInstanceLock()) app.exit()

const ICON = join(import.meta.dirname, '../../resources/icon.png')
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
  devices: { cameras: [], mics: [] },
  neutralState: 'idle',
  failedShortcuts: []
}
let tray: Tray
let quitting = false
let trackerReady = false
/** 落ちたあと、作り直すまで true。続けて落ちたときは true のまま残る */
const down = { overlay: false, tracker: false }
/** ドラッグ中のオーバーレイ。x/y は今の位置 */
let drag: { cursor: Electron.Point; bounds: Electron.Rectangle; x: number; y: number } | null = null
/** PC のロック中・スリープ中 */
const away = { locked: false, suspended: false }

const getState = (): AppState => ({ settings: store.settings, runtime: { ...runtime, neutral: store.neutral } })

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
  const { overlay: o, tracking, lipsync, app: appSettings } = store.settings
  const present = !away.locked && !away.suspended
  // キャリブレーション中はアバターを必ず隠す
  runtime.rendering = o.visible && !runtime.calibrating && present && !down.overlay

  const overlay = getWindow('overlay')
  if (overlay) {
    overlay.setIgnoreMouseEvents(o.locked)
    if (overlay.isAlwaysOnTop() !== o.alwaysOnTop) overlay.setAlwaysOnTop(o.alwaysOnTop, 'screen-saver')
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
  if (!command.camera) cancelNeutral()
  if (!getWindow('tracker') && !down.tracker && (command.camera || command.mic || getWindow('control'))) {
    trackerReady = false
    createTracker().webContents.on('render-process-gone', trackerGone)
  }

  emit('state', getState())
  if (trackerReady) emit('tracker:command', command)
  updateTray()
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
  // 読み込むファイルは、確認を通る openVrm からしか変えられない
  const next = mergeSettings(before, isRecord(patch) ? { ...patch, vrmPath: before.vrmPath } : patch)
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
  runtime.neutralState = runtime.tracker.camera === 'on' ? 'collecting' : 'failed'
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
    store.neutral = neutral
    store.saveSoon()
  }
  sync()
}

function onMotion(frame: MotionFrame) {
  emit('motion', frame)
  if (!frame.face) return
  if (runtime.neutralState === 'collecting') {
    neutralSamples.push(frame)
    if (neutralSamples.length >= NEUTRAL_FRAMES) finishNeutral()
  } else if (!store.neutral && runtime.tracker.camera === 'on' && Date.now() > autoNeutralAt) {
    // 初回は顔が映った時点の姿勢を仮の基準にする
    startNeutral()
  }
}

// ---- VRM --------------------------------------------------------------------

/** 読み込み中か、表示中のファイル。読み込みに成功するまで設定には保存しない */
let vrm = { id: 1, path: '' }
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
}

/** Unity の書き出しツールなどから、起動時の引数で渡された VRM */
const vrmArgument = (argv: string[]) => argv.slice(1).find((a) => /\.vrm$/i.test(a) && !a.startsWith('-'))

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
    return true
  }
  if (confirming) return false
  confirming = true
  try {
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      title: 'カメラ映像の表示確認',
      message: 'キャリブレーション中はWebカメラの実際の映像（生身）が画面に表示されます。',
      detail: 'Discord等で画面共有・配信されていないことを確認しましたか？',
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
  runtime.calibrating = true
  sync()
  createCalibration(ICON).on('closed', () => {
    runtime.calibrating = false
    sync()
  })
  return true
}

// ---- コントロールパネル・トレイ・ショートカット --------------------------------

function openControl() {
  const existing = getWindow('control')
  if (existing) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return
  }
  createControl(ICON).on('closed', () => {
    if (quitting) return
    // ショートカット入力中に閉じられても、停止したままにしない
    registerShortcuts()
    sync()
  })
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
    if (suspended) globalShortcut.unregisterAll()
    else registerShortcuts()
    sync()
  })

  listen('overlay:drag', (phase) => {
    const win = getWindow('overlay')
    if (!win || store.settings.overlay.locked) return void (drag = null)
    const cursor = screen.getCursorScreenPoint()
    if (phase === 'start') {
      const bounds = resolveBounds(store.settings.overlay)
      drag = { cursor, bounds, x: bounds.x, y: bounds.y }
    }
    if (!drag) return
    const x = (drag.x = drag.bounds.x + cursor.x - drag.cursor.x)
    const y = (drag.y = drag.bounds.y + cursor.y - drag.cursor.y)
    // 拡大率の違う画面をまたいでも大きさが変わらないよう、毎回サイズも指定する
    win.setBounds({ ...drag.bounds, x, y })
    if (phase === 'end') {
      drag = null
      patchSettings({ overlay: { x, y } })
    }
  })
  listen('overlay:zoom', (factor) => {
    const { overlay } = store.settings
    if (!overlay.locked && !drag && Number.isFinite(factor)) patchSettings({ overlay: scaleOverlay(overlay, factor) })
  })
  listen('overlay:toggleFrame', () => {
    const { locked, frame } = store.settings.overlay
    if (!locked) patchSettings({ overlay: { frame: !frame } })
  })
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
    if (frame) emit('mic', frame)
  })
  listen('tracker:preview', (value) => {
    const points = parsePreview(value)
    if (points) emit('preview', points)
  })
}

// ---- 起動・終了 ---------------------------------------------------------------

function startOverlay() {
  drag = null
  createOverlay(store.settings).webContents.on('render-process-gone', recoverOverlay)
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

app.on('second-instance', (_event, argv) => {
  if (!app.isReady()) return
  const path = vrmArgument(argv)
  if (path) openVrm(path)
  openControl()
})
// トレイに常駐するため、ウィンドウがなくなっても終了しない
app.on('window-all-closed', () => {})
app.on('before-quit', () => {
  quitting = true
  clearTimeout(neutralTimer)
  store.flush()
})
app.on('will-quit', () => globalShortcut.unregisterAll())

void app.whenReady().then(() => {
  app.setAppUserModelId('com.vnmwna.ovrcerlay')
  store.load()
  const given = vrmArgument(process.argv)
  // 渡されたファイルが使えなければ、いつものアバターを出す
  vrm.path = given && !vrmPathError(given) && isFile(given) ? given : store.settings.vrmPath
  installSecurity(roleOf)
  registerIpc()

  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 32, height: 32, quality: 'best' }))
  tray.on('double-click', openControl)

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
})
