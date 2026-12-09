import { app, BrowserWindow, type WebContents } from 'electron'
import { EVENTS, type EventMap, type Role } from '../shared/channels.ts'
import { PRELOAD } from './paths.ts'
import { isMac } from './platform.ts'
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

/** 画面を 1 つ作る。どの画面にも同じ安全設定を使う */
export function createWindow(role: Role, options: Electron.BrowserWindowConstructorOptions): BrowserWindow {
  const win = new BrowserWindow({
    show: false,
    autoHideMenuBar: true,
    ...options,
    webPreferences: {
      preload: PRELOAD,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      devTools: !app.isPackaged,
      ...options.webPreferences
    }
  })
  if (!isMac) win.removeMenu()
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
export const closeOnCrash = (win: BrowserWindow) => win.webContents.on('render-process-gone', () => win.destroy())
