import { qrSvgDataUrl } from '../../shared/qr.ts'
import { EXPRESSIONS, OVERLAY_SIZE, scaleOverlay } from '../../shared/settings.ts'
import {
  choice, connect, deviceChoice, h, neutralControl, numberField, onState, patch, section, sensitivityRows, slider,
  smoothingRows, toggle
} from '../ui/form.ts'
import '../ui/style.css'
import { EXPRESSION_LABELS, shortcutRows, stopRecording } from './shortcuts.ts'

const { bridge } = window
const isMac = bridge.platform === 'darwin'
const reset = (target: 'view' | 'sensitivity' | 'shortcuts' | 'position', label: string) =>
  h('button', { onclick: () => void bridge.invoke('settings:reset', target) }, label)

// ---- ヘッダー ----------------------------------------------------------------

function header() {
  const name = h('h1')
  const detail = h('small')
  const error = h('small', { class: 'warning', role: 'status' })
  const visible = h('button', {})
  const locked = h('button', {})
  const live = h('div', { class: 'live', role: 'status' })

  onState(({ settings, runtime }) => {
    const { avatar, tracker, iphone, obs } = runtime
    const loaded = avatar.name !== ''
    name.textContent = avatar.state === 'loading' ? '読み込み中…' : loaded ? avatar.name : 'アバター未選択'
    detail.textContent = loaded ? `${avatar.version}${avatar.browSupport ? '' : '・眉の動きは非対応'}` : '.vrm ファイルを選ぶか、ここへドロップ'
    error.textContent = avatar.state === 'error' ? avatar.error : ''

    const o = settings.overlay
    visible.textContent = o.visible ? '表示中' : '非表示'
    visible.setAttribute('aria-pressed', String(o.visible))
    visible.onclick = () => patch({ overlay: { visible: !o.visible } })
    locked.textContent = o.locked ? '位置ロック中' : '位置を調整中'
    locked.setAttribute('aria-pressed', String(o.locked))
    locked.onclick = () => patch({ overlay: { locked: !o.locked } })

    // 準備中もカメラのランプは点くので、停止中とは表示しない
    const devices = ([['カメラ', tracker.camera], ['マイク', tracker.mic]] as const).filter(([, s]) => s === 'on' || s === 'starting')
    const using = (state: string) => devices.filter(([, s]) => s === state).map(([label]) => label).join('・')
    const parts = [using('on') && `${using('on')}使用中`, using('starting') && `${using('starting')}準備中`].filter((v) => v !== '')
    if (iphone.state === 'connected') parts.unshift(`iPhone 接続中（${iphone.deviceName}）`)
    else if (iphone.state === 'waiting') parts.unshift('iPhone 接続待ち')
    if (obs.state === 'running' && obs.clients > 0) parts.push(`OBS 接続中 (${obs.clients})`)
    const activeLive = devices.length > 0 || iphone.state === 'connected'
    live.classList.toggle('on', activeLive)
    live.textContent = runtime.calibrating
      ? 'キャリブレーション中（アバターは非表示）'
      : parts.length
        ? `${parts.join('、')}${devices.some(([label]) => label === 'カメラ') || iphone.state === 'connected' ? '（映像は表示されません）' : ''}`
        : 'カメラ・マイクは停止中'
  })
  return h(
    'header',
    {},
    h(
      'div',
      { class: 'row' },
      h('div', {}, name, detail, error),
      h('button', { class: 'primary', onclick: () => void bridge.invoke('vrm:choose') }, 'VRMを選ぶ')
    ),
    h('div', { class: 'quick' }, visible, locked),
    live
  )
}

// ---- 各タブ ------------------------------------------------------------------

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

const displayTab = () => [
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
    toggle('overlay.frame', '調整中に枠を表示'),
    h('div', { class: 'buttons' }, reset('position', '右下へ戻す')),
    h('small', {}, '「位置を調整中」の間は、アバターをドラッグで移動、ホイールで拡大・縮小、ダブルクリックで枠の表示を切り替えられます。')
  ),
  section(
    '視点',
    slider('view.distance', 'カメラの距離', { min: 0.3, max: 5, step: 0.01 }),
    slider('view.height', 'カメラの高さ', { min: -1, max: 0.5, step: 0.01 }),
    slider('view.offsetX', '左右の位置', { min: -1, max: 1, step: 0.01 }),
    slider('view.light', '明るさ', { min: 0.2, max: 2, step: 0.05 }),
    toggle('view.flip', '左右反転', '見た目を丸ごと反転します'),
    h('div', { class: 'buttons' }, reset('view', '視点を初期値に戻す'))
  )
]

function trackingTab() {
  const status = h('small', { role: 'status' })
  const error = h('small', { class: 'warning', role: 'status' })
  const webcamSection = section(
    'Webカメラ',
    toggle('tracking.cameraEnabled', 'カメラで動かす', '映像は認識だけに使い、表示・保存・送信しません'),
    deviceChoice('tracking.cameraId', 'カメラ', 'cameras'),
    status,
    error
  )

  const iphoneStatus = h('small', { role: 'status' })
  const iphoneError = h('small', { class: 'warning', role: 'status' })
  const qrImg = h('img', { alt: 'iPhone ペアリング用 QR コード' })
  const pinView = h('div', { class: 'pin-code' })
  const hostSelect = h('select', { 'aria-label': '接続先 IP アドレス' })
  const hostNote = h('small')
  let selectedHost = ''
  let lastHostsKey = ''
  let lastQrUri = ''

  const updateQr = (port: number, pin: string) => {
    const host = selectedHost || hostSelect.value
    if (!host || !pin) {
      qrImg.hidden = true
      hostNote.textContent = 'Wi-Fi / LAN の IP アドレスが見つかりません'
      return
    }
    const uri = `ovrcerlay://pair?h=${encodeURIComponent(host)}&p=${port}&c=${encodeURIComponent(pin)}`
    qrImg.hidden = false
    hostNote.textContent = `${host}:${port}`
    if (uri !== lastQrUri) {
      lastQrUri = uri
      qrImg.src = qrSvgDataUrl(uri)
    }
  }

  let latestIphonePort = 39540
  let latestIphonePin = ''
  hostSelect.addEventListener('change', () => {
    selectedHost = hostSelect.value
    updateQr(latestIphonePort, latestIphonePin)
  })

  const iphoneSection = section(
    'iPhone（専用アプリ・ARKit + Vision）',
    toggle('tracking.cameraEnabled', 'iPhone で動かす', 'iPhone 側で顔・体・手を処理し、数値だけを LAN 受信します（Mac / Windows 共通）'),
    iphoneStatus,
    iphoneError,
    h(
      'div',
      { class: 'qr-card' },
      qrImg,
      h(
        'div',
        { class: 'qr-meta' },
        h('small', {}, 'ペアリングコード (6桁)'),
        pinView,
        hostSelect,
        hostNote,
        h('div', { class: 'buttons' }, h('button', { onclick: () => void bridge.invoke('iphone:regeneratePin') }, 'コードを再発行'))
      )
    ),
    numberField('tracking.iphonePort', '受信ポート (UDP)', { min: 1024, max: 65535, help: '同一 Wi-Fi 上の iPhone から待ち受けるポート' }),
    h('small', {}, 'iPhone アプリ（ios/oVRCerlayTracker）で QR コードを読み取るか「LAN から自動検出」するとすぐ接続できます。映像は一切送信されません。')
  )

  const calibrationRow = h(
    'div',
    { class: 'row' },
    h('span', {}, 'キャリブレーション画面', h('small', {}, '実際のカメラ映像が出ます。開く前に確認があります')),
    h('button', { onclick: () => void bridge.invoke('calibration:open') }, '開く…')
  )

  onState(({ settings, runtime: { tracker: t, iphone } }) => {
    const isIphone = settings.tracking.source === 'iphone'
    webcamSection.hidden = isIphone
    iphoneSection.hidden = !isIphone
    calibrationRow.hidden = isIphone

    error.textContent = t.cameraError
    status.textContent =
      t.camera === 'starting'
        ? 'カメラと認識モデルを準備中…'
        : t.camera === 'on'
          ? `${t.faceDetected ? '顔を認識中' : '顔が見つかりません'}・${t.fps.toFixed(0)} fps・1コマ ${t.inferenceMs.toFixed(1)} ms`
          : '停止中'

    iphoneError.textContent = iphone.error
    const extras = [iphone.hasBody && '体', iphone.hasHands && '手'].filter(Boolean).join('・')
    iphoneStatus.textContent =
      iphone.state === 'connected'
        ? `接続中（${iphone.deviceName}）・${iphone.faceDetected ? '顔を認識中' : '顔が見つかりません'}${extras ? `・${extras}検出` : ''}・${iphone.fps.toFixed(0)} fps・1コマ ${iphone.inferenceMs.toFixed(1)} ms`
        : iphone.state === 'waiting'
          ? `待機中（UDP ${iphone.port}）— iPhone アプリから接続してください`
          : iphone.state === 'error'
            ? '受信エラー'
            : '停止中'

    latestIphonePort = settings.tracking.iphonePort
    latestIphonePin = iphone.pin || settings.tracking.iphonePin
    pinView.textContent = latestIphonePin || '------'
    const hostsKey = JSON.stringify(iphone.addresses)
    if (hostsKey !== lastHostsKey) {
      lastHostsKey = hostsKey
      const list = iphone.addresses.length ? iphone.addresses : []
      hostSelect.hidden = list.length <= 1
      hostSelect.replaceChildren(...list.map((ip) => h('option', { value: ip }, ip)))
      if (!list.includes(selectedHost)) selectedHost = list[0] ?? ''
      if (selectedHost) hostSelect.value = selectedHost
    }
    updateQr(latestIphonePort, latestIphonePin)
  })

  return [
    section(
      'トラッキング元',
      choice(
        'tracking.source',
        '認識に使う機器',
        [
          ['camera', 'Webカメラ（このPC）'],
          ['iphone', 'iPhone（専用アプリ・高精細）']
        ],
        'iPhone は TrueDepth カメラと iPhone の処理能力を使い、PC の負荷を抑えます'
      )
    ),
    webcamSection,
    iphoneSection,
    section('調整', neutralControl(), calibrationRow),
    section(
      '動き',
      toggle('tracking.mirror', '鏡のように動かす', '右を向くと、画面でも右を向きます'),
      toggle('tracking.linkBlink', '両目のまばたきを揃える', 'ウインクはできなくなります'),
      toggle('tracking.pose', '肩と体の動きを追う'),
      toggle('tracking.hands', '手の動きを追う', '負荷が増えます')
    ),
    section('感度', ...sensitivityRows(), h('div', { class: 'buttons' }, reset('sensitivity', '感度と手ブレ補正を初期値に戻す'))),
    section('手ブレ補正（大きいほど滑らか・遅れ気味）', ...smoothingRows())
  ]
}

function lipsyncTab() {
  const meter = h('meter', { min: 0, max: 1, 'aria-label': 'マイクの音量' })
  const error = h('small', { class: 'warning', role: 'status' })
  onState(({ runtime: { tracker } }) => {
    meter.value = tracker.micLevel
    error.textContent = tracker.micError
  })
  return [
    section(
      'マイク',
      toggle('lipsync.micEnabled', 'マイクで口を動かす', '音量の計算だけに使い、録音・送信しません'),
      deviceChoice('lipsync.micId', 'マイク', 'mics'),
      meter,
      error,
      slider('lipsync.gate', '反応し始める音量', { min: -80, max: -10, step: 1, format: (v) => `${v}dB`, help: '雑音で動くなら上げる' }),
      slider('lipsync.gain', '口の開きやすさ', { min: 0.2, max: 4, step: 0.05 })
    ),
    section(
      '組み合わせ',
      choice('lipsync.mode', 'カメラとマイク', [
        ['both', '併用'],
        ['camera', 'カメラ優先'],
        ['mic', 'マイク優先']
      ]),
      h('small', {}, '併用は大きく開いているほうを使います。カメラ優先は、顔を見失った間だけマイクに切り替わります。')
    )
  ]
}

function expressionTab() {
  const toggleButton = (name: string, label: string) =>
    h('button', { 'data-name': name, onclick: () => void bridge.invoke('expression:toggle', name) }, label)
  const presets = EXPRESSIONS.map((name) => toggleButton(name, EXPRESSION_LABELS[name]!))
  const extras = h('div', { class: 'buttons' })
  let shown = ''
  onState(({ runtime }) => {
    const custom = runtime.avatar.expressions.filter((n) => !Object.hasOwn(EXPRESSION_LABELS, n))
    if (custom.join('\n') !== shown) {
      shown = custom.join('\n')
      extras.replaceChildren(...custom.map((name) => toggleButton(name, name)))
    }
    for (const button of [...presets, ...extras.querySelectorAll('button')]) {
      const name = button.dataset.name!
      button.setAttribute('aria-pressed', String(name === (runtime.expression || 'neutral')))
      button.disabled = name !== 'neutral' && !runtime.avatar.expressions.includes(name)
    }
  })
  return [
    section('表情', h('div', { class: 'grid' }, ...presets), extras, h('small', {}, 'もう一度押すと通常に戻ります。押せない表情はアバターに含まれていません。')),
    section('ショートカットキー', ...shortcutRows(), h('div', { class: 'buttons' }, reset('shortcuts', 'キーを初期値に戻す')))
  ]
}

function obsTab() {
  const status = h('small', { role: 'status' })
  const error = h('small', { class: 'warning', role: 'status' })
  const urlInput = h('input', { type: 'text', class: 'mono', readonly: true, placeholder: '有効にすると URL が表示されます' })
  const copyFeedback = h('small', { class: 'ok', role: 'status' })
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  const copyBtn = h(
    'button',
    {
      class: 'primary',
      onclick: async () => {
        if (await bridge.invoke('obs:copyUrl')) {
          copyFeedback.textContent = 'OBS 用 URL をクリップボードにコピーしました'
          clearTimeout(copyTimer)
          copyTimer = setTimeout(() => (copyFeedback.textContent = ''), 3000)
        }
      }
    },
    'URLをコピー'
  )
  const regenBtn = h('button', { onclick: () => void bridge.invoke('obs:regenerateToken') }, 'URLを再発行')

  const preset = (w: number, hh: number, label: string) =>
    h('button', { onclick: () => patch({ obs: { width: w, height: hh } }) }, label)

  const wsPassword = h('input', {
    type: 'password',
    class: 'pw',
    placeholder: '未設定なら空欄',
    autocomplete: 'off'
  })
  const setupOk = h('small', { class: 'ok', role: 'status' })
  const setupErr = h('small', { class: 'warning', role: 'status' })
  let busy = false
  let serverReady = false
  const setupBtn = h(
    'button',
    {
      class: 'primary',
      onclick: async () => {
        if (busy || !serverReady) return
        busy = true
        setupBtn.disabled = true
        setupOk.textContent = 'OBS へ接続中…'
        setupErr.textContent = ''
        try {
          const res = await bridge.invoke('obs:setup', { password: wsPassword.value })
          if (res.ok) {
            setupOk.textContent = res.message
            setupErr.textContent = ''
          } else {
            setupOk.textContent = ''
            setupErr.textContent = res.message
          }
        } finally {
          busy = false
          setupBtn.disabled = !serverReady
        }
      }
    },
    'OBS の現在のシーンに追加 / 更新'
  )

  onState(({ runtime: { obs } }) => {
    serverReady = obs.state === 'running' && obs.url !== ''
    urlInput.value = obs.url
    copyBtn.disabled = !serverReady
    setupBtn.disabled = busy || !serverReady
    error.textContent = obs.error
    status.textContent =
      obs.state === 'running'
        ? obs.clients > 0
          ? `配信中 — OBS から ${obs.clients} 件接続中`
          : '待機中 — 下の URL を OBS のブラウザソースに追加するか、1クリック追加を使ってください'
        : obs.state === 'error'
          ? 'サーバー起動エラー'
          : '停止中'
  })

  return [
    section(
      'OBS 透過ブラウザソース',
      toggle('obs.enabled', 'OBS 用ローカルサーバーを有効にする', '127.0.0.1 のみで待ち受け、プラグイン不要で透過アバターを OBS に渡します'),
      status,
      error,
      h('div', { class: 'url-box' }, urlInput, copyBtn),
      copyFeedback,
      h('div', { class: 'buttons' }, regenBtn, preset(1280, 720, '1280×720'), preset(1920, 1080, '1920×1080'), preset(800, 800, '800×800')),
      numberField('obs.width', 'ブラウザソースの幅 (px)', { min: 160, max: 3840 }),
      numberField('obs.height', 'ブラウザソースの高さ (px)', { min: 160, max: 2160 }),
      numberField('obs.port', 'ローカルポート', { min: 1024, max: 65535 }),
      toggle(
        'obs.hideDesktopOverlay',
        'OBS 接続中はデスクトップのオーバーレイを隠す',
        '描画の二重負荷を防ぎます（トラッキングと口パクは動き続けます）'
      )
    ),
    section(
      'OBS へ 1 クリック自動追加（OBS WebSocket）',
      numberField('obs.wsPort', 'OBS WebSocket ポート', { min: 1024, max: 65535 }),
      h('label', { class: 'row' }, h('span', {}, 'パスワード', h('small', {}, '保存されず、この操作にのみ使います')), wsPassword),
      h('div', { class: 'buttons' }, setupBtn),
      setupOk,
      setupErr,
      h('small', {}, 'OBS 28 以降で「ツール > WebSocket サーバー設定 > WebSocket サーバーを有効にする」を ON にして押すと、現在のシーンに「oVRCerlay」ソースを自動登録します。')
    )
  ]
}

const otherTab = () => [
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

// ---- 組み立て ----------------------------------------------------------------

const tabs: [string, (Node | string)[]][] = [
  ['表示', displayTab()],
  ['トラッキング', trackingTab()],
  ['口パク', lipsyncTab()],
  ['表情・キー', expressionTab()],
  ['OBS', obsTab()],
  ['その他', otherTab()]
]
const panels = tabs.map(([, children], i) => h('div', { role: 'tabpanel', id: `panel-${i}`, hidden: true }, ...children))
const main = h('main', {}, ...panels)
const select = (index: number) => {
  // 見えないところで、キーの設定を書き換えない
  stopRecording()
  panels.forEach((panel, i) => (panel.hidden = i !== index))
  buttons.forEach((button, i) => button.setAttribute('aria-selected', String(i === index)))
  main.scrollTop = 0
}
const buttons = tabs.map(([label], i) => h('button', { role: 'tab', 'aria-controls': `panel-${i}`, onclick: () => select(i) }, label))

document.body.append(header(), h('nav', { role: 'tablist' }, ...buttons), main)
select(0)

function droppedFile(dt: DataTransfer | null): File | null {
  if (!dt) return null
  if (dt.files.length > 0) return dt.files[0] ?? null
  for (const item of dt.items) {
    if (item.kind === 'file') return item.getAsFile()
  }
  return null
}

addEventListener('dragenter', (e) => {
  e.preventDefault()
  document.body.classList.add('dropping')
})
addEventListener('dragover', (e) => {
  e.preventDefault()
  document.body.classList.add('dropping')
})
addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('dropping')
})
addEventListener('drop', (e) => {
  e.preventDefault()
  document.body.classList.remove('dropping')
  const file = droppedFile(e.dataTransfer)
  if (file) void bridge.invoke('vrm:open', bridge.pathForFile(file))
})

await connect()
