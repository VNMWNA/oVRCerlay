import { powerMonitor, powerSaveBlocker } from 'electron'
import { isPresent, lifecycle, sync } from './app-state.ts'
import { closeCalibration } from './calibration.ts'
import { isMac } from './platform.ts'

let blocker: number | null = null

/** カメラ/マイクの使用中は、macOS の App Nap で止めない */
export function keepAwake(active: boolean) {
  if (!isMac) return
  if (active && blocker === null) {
    blocker = powerSaveBlocker.start('prevent-app-suspension')
  } else if (!active && blocker !== null) {
    powerSaveBlocker.stop(blocker)
    blocker = null
  }
}

/** PC のロック中・スリープ中は、アバターもカメラも止める */
export function watchPresence() {
  const set = (patch: Partial<typeof lifecycle>) => () => {
    Object.assign(lifecycle, patch)
    // 離席中に映像が出たままにしない
    if (!isPresent()) closeCalibration()
    sync()
  }
  powerMonitor.on('lock-screen', set({ locked: true }))
  powerMonitor.on('unlock-screen', set({ locked: false }))
  powerMonitor.on('suspend', set({ suspended: true }))
  powerMonitor.on('resume', set({ suspended: false }))
}
