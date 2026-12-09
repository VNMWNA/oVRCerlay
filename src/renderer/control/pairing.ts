import { h, onState } from '../ui/form.ts'
import { qrSvgDataUrl } from './qr.ts'

/** iPhone アプリで読み取る QR コードと、6 桁のコード */
export function pairingCard() {
  const qr = h('img', { alt: 'iPhone ペアリング用 QR コード' })
  const code = h('div', { class: 'pin-code' })
  const hosts = h('select', { 'aria-label': '接続先 IP アドレス', onchange: () => selectHost(hosts.value) })
  const note = h('small')
  let host = ''
  let port = 0
  let pin = ''
  let shownHosts = ''
  let shownUri = ''

  const update = () => {
    qr.hidden = !host || !pin
    note.textContent = qr.hidden ? 'Wi-Fi / LAN の IP アドレスが見つかりません' : `${host}:${port}`
    if (qr.hidden) return
    const uri = `ovrcerlay://pair?h=${encodeURIComponent(host)}&p=${port}&c=${encodeURIComponent(pin)}`
    if (uri === shownUri) return
    shownUri = uri
    qr.src = qrSvgDataUrl(uri)
  }
  const selectHost = (value: string) => {
    host = value
    update()
  }

  onState(({ settings: { tracking }, runtime: { iphone } }) => {
    port = tracking.iphonePort
    pin = iphone.pin || tracking.iphonePin
    code.textContent = pin || '------'
    const list = iphone.addresses
    const key = JSON.stringify(list)
    if (key !== shownHosts) {
      shownHosts = key
      hosts.hidden = list.length <= 1
      hosts.replaceChildren(...list.map((ip) => h('option', { value: ip }, ip)))
      if (!list.includes(host)) host = list[0] ?? ''
      if (host) hosts.value = host
    }
    update()
  })

  return h(
    'div',
    { class: 'qr-card' },
    qr,
    h(
      'div',
      { class: 'qr-meta' },
      h('small', {}, 'ペアリングコード (6桁)'),
      code,
      hosts,
      note,
      h('div', { class: 'buttons' }, h('button', { onclick: () => void window.bridge.invoke('iphone:regeneratePin') }, 'コードを再発行'))
    )
  )
}
