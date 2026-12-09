import { app } from 'electron'
import { isMac } from './platform.ts'
import { getWindow } from './windows.ts'

let policy: 'regular' | 'accessory' | null = null

/** macOS では、コントロールやキャリブレーションがある間だけ Dock に出す */
export function syncActivationPolicy() {
  if (!isMac) return
  const next = getWindow('control') || getWindow('calibration') ? 'regular' : 'accessory'
  if (next === policy) return
  policy = next
  app.setActivationPolicy(next)
}
