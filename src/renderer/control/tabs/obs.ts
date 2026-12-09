import type { ObsStatus } from '../../../shared/state.ts'
import { h, numberField, onState, patch, section, toggle } from '../../ui/form.ts'

const { bridge } = window

const isReady = (obs: ObsStatus) => obs.state === 'running' && obs.url !== ''

function statusText({ state, clients }: ObsStatus) {
  if (state === 'error') return 'サーバー起動エラー'
  if (state === 'off') return '停止中'
  return clients > 0
    ? `配信中 — OBS から ${clients} 件接続中`
    : '待機中 — 下の URL を OBS のブラウザソースに追加するか、1クリック追加を使ってください'
}

function copyButton(feedback: HTMLElement) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const button = h(
    'button',
    {
      class: 'primary',
      onclick: async () => {
        if (!(await bridge.invoke('obs:copyUrl'))) return
        feedback.textContent = 'OBS 用 URL をクリップボードにコピーしました'
        clearTimeout(timer)
        timer = setTimeout(() => (feedback.textContent = ''), 3000)
      }
    },
    'URLをコピー'
  )
  onState(({ runtime: { obs } }) => (button.disabled = !isReady(obs)))
  return button
}

function sourceSection() {
  const status = h('small', { role: 'status' })
  const error = h('small', { class: 'warning', role: 'status' })
  const url = h('input', { type: 'text', class: 'mono', readonly: true, placeholder: '有効にすると URL が表示されます' })
  const copied = h('small', { class: 'ok', role: 'status' })
  const size = (width: number, height: number) =>
    h('button', { onclick: () => patch({ obs: { width, height } }) }, `${width}×${height}`)

  onState(({ runtime: { obs } }) => {
    url.value = obs.url
    error.textContent = obs.error
    status.textContent = statusText(obs)
  })
  return section(
    'OBS 透過ブラウザソース',
    toggle('obs.enabled', 'OBS 用ローカルサーバーを有効にする', '127.0.0.1 のみで待ち受け、プラグイン不要で透過アバターを OBS に渡します'),
    status,
    error,
    h('div', { class: 'url-box' }, url, copyButton(copied)),
    copied,
    h(
      'div',
      { class: 'buttons' },
      h('button', { onclick: () => void bridge.invoke('obs:regenerateToken') }, 'URLを再発行'),
      size(1280, 720),
      size(1920, 1080),
      size(800, 800)
    ),
    numberField('obs.width', 'ブラウザソースの幅 (px)', { min: 160, max: 3840 }),
    numberField('obs.height', 'ブラウザソースの高さ (px)', { min: 160, max: 2160 }),
    numberField('obs.port', 'ローカルポート', { min: 1024, max: 65535 }),
    toggle(
      'obs.hideDesktopOverlay',
      'OBS 接続中はデスクトップのオーバーレイを隠す',
      '描画の二重負荷を防ぎます（トラッキングと口パクは動き続けます）'
    )
  )
}

function setupSection() {
  const password = h('input', { type: 'password', class: 'pw', placeholder: '未設定なら空欄', autocomplete: 'off' })
  const done = h('small', { class: 'ok', role: 'status' })
  const failed = h('small', { class: 'warning', role: 'status' })
  let busy = false
  let ready = false
  const setup = async () => {
    if (busy || !ready) return
    busy = true
    button.disabled = true
    done.textContent = 'OBS へ接続中…'
    failed.textContent = ''
    try {
      const { ok, message } = await bridge.invoke('obs:setup', { password: password.value })
      done.textContent = ok ? message : ''
      failed.textContent = ok ? '' : message
    } finally {
      busy = false
      button.disabled = !ready
    }
  }
  const button = h('button', { class: 'primary', onclick: () => void setup() }, 'OBS の現在のシーンに追加 / 更新')

  onState(({ runtime: { obs } }) => {
    ready = isReady(obs)
    button.disabled = busy || !ready
  })
  return section(
    'OBS へ 1 クリック自動追加（OBS WebSocket）',
    numberField('obs.wsPort', 'OBS WebSocket ポート', { min: 1024, max: 65535 }),
    h('label', { class: 'row' }, h('span', {}, 'パスワード', h('small', {}, '保存されず、この操作にのみ使います')), password),
    h('div', { class: 'buttons' }, button),
    done,
    failed,
    h('small', {}, 'OBS 28 以降で「ツール > WebSocket サーバー設定 > WebSocket サーバーを有効にする」を ON にして押すと、現在のシーンに「oVRCerlay」ソースを自動登録します。')
  )
}

export const obsTab = () => [sourceSection(), setupSection()]
