import { app, BrowserWindow, screen, type Rectangle, type WebContents } from 'electron'
import { join } from 'node:path'
import type { Settings } from '../shared/settings.ts'
import { EVENTS } from '../shared/channels.ts'
import type { EventMap, Role } from '../shared/types.ts'
import { pageUrl } from './security.ts'

const windows = new Map<Role, BrowserWindow>()

export const getWindow = (role: Role) => windows.get(role)

export function roleOf(contents: WebContents | null): Role | undefined {
  for (const [role, win] of windows) if (!win.isDestroyed() && win.webContents === contents) return role
  return undefined
}

export function emit<K extends keyof EventMap>(channel: K, payload: EventMap[K], roles = EVENTS[channel]) {
  for (const role of roles) {
    const win = windows.get(role)
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

function create(role: Role, options: Electron.BrowserWindowConstructorOptions): BrowserWindow {
  const win = new BrowserWindow({
    show: false,
    autoHideMenuBar: true,
    ...options,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      devTools: !app.isPackaged,
      ...options.webPreferences
    }
  })
  if (process.platform !== 'darwin') win.removeMenu()
  windows.set(role, win)
  win.on('closed', () => {
    if (windows.get(role) === win) windows.delete(role)
  })
  win.webContents.on('console-message', ({ level, message }) => {
    if (level === 'error' || level === 'warning') console.warn(`[${role}] ${message}`)
  })
  void win.loadURL(pageUrl(role))
  return win
}

/** 操作用の画面が落ちたら閉じる。真っ白なまま残すと、ショートカットの停止やアバターの非表示が解けない */
const closeOnCrash = (win: BrowserWindow) => win.webContents.on('render-process-gone', () => win.destroy())

/** 保存位置が今のディスプレイ構成で見えなくなる場合は、主ディスプレイの右下へ戻す */
export function resolveBounds(o: Pick<Settings['overlay'], 'x' | 'y' | 'width' | 'height'>): Rectangle {
  const { x, y, width, height } = o
  const rounded = (bounds: Rectangle): Rectangle => ({
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height)
  })
  if (x !== null && y !== null) {
    const visible = screen.getAllDisplays().some(({ bounds: d }) => {
      const w = Math.min(x + width, d.x + d.width) - Math.max(x, d.x)
      const h = Math.min(y + height, d.y + d.height) - Math.max(y, d.y)
      return w >= 60 && h >= 60
    })
    if (visible) return rounded({ x, y, width, height })
  }
  const area = screen.getPrimaryDisplay().workArea
  return rounded({ x: area.x + area.width - width, y: area.y + area.height - height, width, height })
}

export function createOverlay(settings: Settings) {
  const isMac = process.platform === 'darwin'
  const win = create('overlay', {
    ...resolveBounds(settings.overlay),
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
    focusable: isMac ? !settings.overlay.locked : false,
    ...(isMac
      ? { acceptFirstMouse: true, hiddenInMissionControl: true, enableLargerThanScreen: true, roundedCorners: false }
      : {})
  })
  if (isMac) {
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: settings.overlay.alwaysOnTop,
      skipTransformProcessType: true
    })
  }
  return win
}

export function createControl(icon: string) {
  const win = create('control', {
    width: 480,
    height: 760,
    minWidth: 420,
    minHeight: 480,
    title: 'oVRCerlay',
    backgroundColor: '#14181d',
    ...(process.platform === 'darwin' ? {} : { icon })
  })
  closeOnCrash(win)
  win.once('ready-to-show', () => win.show())
  return win
}

/** カメラ・マイクを扱う唯一の常駐ページ。ウィンドウとして表示されることはない */
export function createTracker() {
  return create('tracker', {
    width: 320,
    height: 240,
    skipTaskbar: true,
    focusable: false,
    webPreferences: { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' }
  })
}

export function createCalibration(icon: string) {
  const win = create('calibration', {
    width: 720,
    height: 780,
    minWidth: 560,
    minHeight: 600,
    title: 'oVRCerlay キャリブレーション（カメラ映像表示中）',
    backgroundColor: '#14181d',
    webPreferences: { autoplayPolicy: 'no-user-gesture-required' },
    ...(process.platform === 'darwin' ? {} : { icon })
  })
  closeOnCrash(win)
  // 確認ダイアログに加えた保険。Windows の画面共有・録画にこのウィンドウを写さない
  win.setContentProtection(true)
  win.once('ready-to-show', () => win.show())
  return win
}
