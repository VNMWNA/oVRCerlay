import { OVERLAY_SIZE, scaleOverlay } from '../../../shared/settings.ts'
import { h, onState, patch, section, slider, toggle } from '../../ui/form.ts'
import { resetButton } from '../reset.ts'

/** 持ち物つきのアバターを読み込んでいるときだけ出す */
function propSection() {
  const name = h('small')
  const root = section('持ち物', toggle('avatar.prop', '手に持つ', '手の動きを追っていないときは、胸の前で持ちます'), name)
  onState(({ runtime: { avatar } }) => {
    root.hidden = avatar.prop === ''
    name.textContent = `このアバターの持ち物: ${avatar.prop}`
  })
  return root
}

export const displayTab = () => [
  propSection(),
  section(
    '位置と大きさ',
    slider('overlay.height', '大きさ', {
      min: OVERLAY_SIZE.minHeight,
      max: OVERLAY_SIZE.max,
      step: 10,
      format: (v) => `${Math.round(v)}px`,
      set: (v, { overlay: o }) => patch({ overlay: scaleOverlay(o, v / o.height) })
    }),
    slider('overlay.width', '枠の横幅', { min: OVERLAY_SIZE.minWidth, max: OVERLAY_SIZE.max, step: 10, format: (v) => `${Math.round(v)}px` }),
    toggle('overlay.alwaysOnTop', '最前面に表示'),
    h('div', { class: 'buttons' }, resetButton('position', '右下へ戻す')),
    h('small', {}, '「位置を調整中」の間は、アバターをドラッグで移動、ホイールで拡大・縮小、ダブルクリックで枠の表示を切り替えられます。')
  ),
  section(
    '視点',
    slider('view.distance', 'カメラの距離', { min: 0.3, max: 5, step: 0.01 }),
    slider('view.height', 'カメラの高さ', { min: -1, max: 0.5, step: 0.01 }),
    slider('view.offsetX', '左右の位置', { min: -1, max: 1, step: 0.01 }),
    slider('view.light', '明るさ', { min: 0.2, max: 2, step: 0.05 }),
    toggle('view.flip', '左右反転', '見た目を丸ごと反転します'),
    h('div', { class: 'buttons' }, resetButton('view', '視点を初期値に戻す'))
  )
]
