import { choice, h, section, slider, toggle } from '../../ui/form.ts'

const isMac = window.bridge.platform === 'darwin'

export const otherTab = () => [
  section(
    '負荷',
    choice('performance.fps', '描画の上限', [
      [60, '60 fps'],
      [30, '30 fps']
    ]),
    slider('performance.pixelRatio', '描画の細かさ', { min: 0.5, max: 2, step: 0.25 }),
    choice('tracking.resolution', 'カメラの解像度', [
      ['320x240', '320 × 240'],
      ['640x480', '640 × 480'],
      ['1280x720', '1280 × 720']
    ]),
    choice('tracking.cameraFps', 'カメラの速さ', [
      [30, '30 fps'],
      [15, '15 fps']
    ]),
    choice('tracking.delegate', '認識に使う装置', [
      ['GPU', 'GPU'],
      ['CPU', 'CPU']
    ], 'VRChatがGPUを使い切るならCPU'),
    h('small', {}, 'アバターを非表示にすると、描画・カメラ・マイクはすべて止まります。')
  ),
  section(
    'アプリ',
    toggle('app.openPanelOnStart', '起動時にこの画面を開く'),
    toggle(
      'app.hidePanelFromCapture',
      'この画面を配信に映さない',
      isMac ? '画面共有や録画から除外を試みます（macOS ではアプリによって映る場合があります）' : '画面共有や録画から、この画面だけを除外します'
    )
  )
]
