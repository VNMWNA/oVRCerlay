import { screen, type Point, type Rectangle } from 'electron'
import type { Settings } from '../../shared/settings.ts'

type Overlay = Settings['overlay']

interface Drag {
  /** 始めたときのカーソルと枠 */
  cursor: Point
  bounds: Rectangle
  /** 今の位置 */
  x: number
  y: number
}

export const placement = { drag: null as Drag | null }

/** 保存位置が今のディスプレイ構成で見えなくなる場合は、主ディスプレイの右下へ戻す */
export function resolveBounds(o: Pick<Overlay, 'x' | 'y' | 'width' | 'height'>): Rectangle {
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


/** 設定を変える前に、枠の位置を決め直す。next を書き換える */
export function settleOverlay(before: Overlay, next: Overlay) {
  const { drag } = placement
  // ドラッグの途中でロックや非表示になったら、その場で位置を確定する
  if (drag && (next.locked || !next.visible)) {
    next.x = drag.x
    next.y = drag.y
    placement.drag = null
  }
  // サイズだけ変わったときは足元の中央を固定して拡縮する
  if (before.width !== next.width || before.height !== next.height) {
    const from = resolveBounds(before)
    if (before.x === next.x) next.x = Math.round(from.x + (from.width - next.width) / 2)
    if (before.y === next.y) next.y = from.y + from.height - next.height
  }
}
