import { app } from 'electron'
import { lifecycle, sync } from './app-state.ts'
import { syncActivationPolicy } from './dock.ts'
import { ICON } from './paths.ts'
import { isMac } from './platform.ts'
import { restoreShortcuts } from './shortcuts.ts'
import { closeOnCrash, createWindow, getWindow } from './windows.ts'

function createControl() {
  const win = createWindow('control', {
    width: 480,
    height: 760,
    minWidth: 420,
    minHeight: 480,
    title: 'oVRCerlay',
    backgroundColor: '#14181d',
    ...(isMac ? {} : { icon: ICON })
  })
  closeOnCrash(win)
  win.once('ready-to-show', () => win.show())
  return win
}

export function openControl() {
  const existing = getWindow('control')
  if (existing) {
    syncActivationPolicy()
    if (isMac) app.focus({ steal: true })
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return
  }
  createControl().on('closed', () => {
    if (lifecycle.quitting) return
    restoreShortcuts()
    sync()
  })
  syncActivationPolicy()
  if (isMac) app.focus({ steal: true })
  sync()
}
