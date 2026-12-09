import { lifecycle, sync } from './app-state.ts'
import { getWindow } from './windows.ts'

type Recoverable = 'overlay' | 'tracker'

/** 落ちたあと、まだ作り直していない画面。続けて落ちたときは残ったままになる */
const down = new Set<Recoverable>()

export const isDown = (role: Recoverable) => down.has(role)

/** 落ちた画面を作り直す。続けて落ちるときは間隔を延ばし、5回でやめる */
export function recovery(role: Recoverable, restart: () => void, giveUp: () => void) {
  let count = 0
  let last = 0
  return () => {
    if (lifecycle.quitting) return
    const now = Date.now()
    if (now - last > 120_000) count = 0
    last = now
    down.add(role)
    getWindow(role)?.destroy()
    if (count === 5) giveUp()
    else {
      setTimeout(() => {
        if (lifecycle.quitting) return
        down.delete(role)
        restart()
      }, 1000 * 2 ** count++)
    }
    sync()
  }
}
