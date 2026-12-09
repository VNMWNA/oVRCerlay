import { screen } from 'electron'
import { scaleOverlay } from '../../shared/settings.ts'
import { store } from '../app-state.ts'
import { patchSettings } from '../settings/patch.ts'
import { getWindow } from '../windows.ts'
import { placement, resolveBounds } from './placement.ts'

export function dragOverlay(phase: 'start' | 'move' | 'end') {
  const win = getWindow('overlay')
  if (!win || store.settings.overlay.locked) return void (placement.drag = null)
  const cursor = screen.getCursorScreenPoint()
  if (phase === 'start') {
    const bounds = resolveBounds(store.settings.overlay)
    placement.drag = { cursor, bounds, x: bounds.x, y: bounds.y }
  }
  const { drag } = placement
  if (!drag) return
  drag.x = Math.round(drag.bounds.x + cursor.x - drag.cursor.x)
  drag.y = Math.round(drag.bounds.y + cursor.y - drag.cursor.y)
  // 拡大率の違う画面をまたいでも大きさが変わらないよう、毎回サイズも指定する
  win.setBounds({ ...drag.bounds, x: drag.x, y: drag.y })
  if (phase === 'end') {
    placement.drag = null
    // macOS のメニューバーなどでクランプされた後の、実際の位置を保存する
    const { x, y } = win.getBounds()
    patchSettings({ overlay: { x, y } })
  }
}

let zoom: { width: number; height: number; time: number } | null = null

export function zoomOverlay(factor: number) {
  const { locked, width, height } = store.settings.overlay
  if (locked || placement.drag || !Number.isFinite(factor)) return
  const now = Date.now()
  // macOS のトラックパッドでは 1 回の変化が 1px 未満のことがあるため、連続ズーム中は小数の大きさを保つ
  const current =
    zoom && now - zoom.time < 400 && Math.round(zoom.width) === width && Math.round(zoom.height) === height
      ? zoom
      : { width, height }
  zoom = { ...scaleOverlay(current, factor), time: now }
  const nextWidth = Math.round(zoom.width)
  const nextHeight = Math.round(zoom.height)
  if (nextWidth !== width || nextHeight !== height) patchSettings({ overlay: { width: nextWidth, height: nextHeight } })
}
