import { h, onState, patch } from '../ui/form.ts'

const { bridge } = window

/** 画面の上に常に出す、アバターの名前・表示の切替・カメラとマイクの使用状況 */
export function header() {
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
