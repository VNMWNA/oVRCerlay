import {
  rangeOf, type RangePath, type SettingPath, type Settings, type SettingsPatch, type SettingValue
} from '../../shared/settings.ts'
import type { AppState } from '../../shared/state.ts'
import { trackingSource } from '../../shared/tracking-source.ts'

type Props = Record<string, string | number | boolean | ((event: Event) => void)>
type Child = Node | string

/** h('button', { class: 'x', onclick: fn }, '文字') の形で要素を作る */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]) {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (typeof value === 'function') el.addEventListener(key.slice(2), value)
    else if (typeof value === 'boolean') el.toggleAttribute(key, value)
    else el.setAttribute(key, String(value))
  }
  el.append(...children)
  return el
}

const updaters: ((state: AppState) => void)[] = []

/** 状態が変わるたびに呼ばれる処理を登録する */
export const onState = (fn: (state: AppState) => void) => void updaters.push(fn)

export async function connect() {
  const run = (state: AppState) => updaters.forEach((fn) => fn(state))
  window.bridge.on('state', run)
  run(await window.bridge.invoke('state:get'))
}

export const patch = (p: SettingsPatch) => void window.bridge.invoke('settings:patch', p)

const read = (settings: Settings, path: SettingPath): unknown => {
  const [section, key] = path.split('.') as [keyof Settings, string]
  return (settings[section] as unknown as Record<string, unknown>)[key]
}
const write = (path: SettingPath, value: unknown) => {
  const [section, key] = path.split('.') as [string, string]
  patch({ [section]: { [key]: value } } as SettingsPatch)
}

const note = (text?: string) => (text ? [h('small', {}, text)] : [])

export function toggle(path: SettingPath<boolean>, label: string, help?: string) {
  const input = h('input', { type: 'checkbox', role: 'switch', onchange: () => write(path, input.checked) })
  onState(({ settings }) => (input.checked = read(settings, path) as boolean))
  return h('label', { class: 'row' }, h('span', {}, label, ...note(help)), input)
}

interface SliderOptions {
  step: number
  format?: (v: number) => string
  help?: string
  /** 1 項目の書き換えでは済まないとき */
  set?: (v: number, s: Settings) => void
}

/** つまみの範囲は、設定の定義 (shared/settings.ts) から決まる */
export function slider(path: RangePath, label: string, o: SliderOptions) {
  let settings: Settings
  let editing: ReturnType<typeof setTimeout> | undefined
  const format = o.format ?? ((v) => `${Math.round(v * 100)}%`)
  const output = h('output')
  const show = () => {
    // 操作中のつまみを、遅れて届いた値で引き戻さない (:active はマウス、editing はキーボード)
    if (editing || input.matches(':active')) return
    const value = read(settings, path) as number
    input.valueAsNumber = value
    output.textContent = format(value)
  }
  const showSoon = () => {
    clearTimeout(editing)
    editing = setTimeout(() => {
      editing = undefined
      show()
    }, 400)
  }
  const input = h('input', {
    type: 'range',
    ...rangeOf(path),
    step: o.step,
    oninput: () => {
      const value = input.valueAsNumber
      output.textContent = format(value)
      if (o.set) o.set(value, settings)
      else write(path, value)
      showSoon()
    },
    onchange: showSoon
  })
  onState((state) => {
    settings = state.settings
    show()
  })
  return h('label', { class: 'row slider' }, h('span', {}, label, ...note(o.help)), input, output)
}

export function choice<P extends SettingPath<string | number>>(
  path: P,
  label: string,
  options: [value: SettingValue<P> & (string | number), text: string][],
  help?: string
) {
  const select = h(
    'select',
    { onchange: () => write(path, options[select.selectedIndex]![0]) },
    ...options.map(([value, text]) => h('option', { value }, text))
  )
  onState(({ settings }) => (select.value = String(read(settings, path))))
  return h('label', { class: 'row' }, h('span', {}, label, ...note(help)), select)
}

/** カメラ・マイクの選択。接続が外れている機器も、選択中なら消さずに残す */
export function deviceChoice(path: 'tracking.cameraId' | 'lipsync.micId', label: string, kind: 'cameras' | 'mics') {
  const select = h('select', { onchange: () => write(path, select.value) })
  let shown = ''
  onState(({ settings, runtime }) => {
    const current = read(settings, path) as string
    const list = [{ id: '', label: '既定のデバイス' }, ...runtime.devices[kind]]
    if (!list.some((d) => d.id === current)) list.push({ id: current, label: '（未接続のデバイス）' })
    const key = JSON.stringify(list)
    if (key !== shown) {
      shown = key
      select.replaceChildren(...list.map((d) => h('option', { value: d.id }, d.label)))
    }
    select.value = current
  })
  return h('label', { class: 'row' }, h('span', {}, label), select)
}

/** 整数の入力欄。範囲はつまみと同じく、設定の定義から決まる */
export function numberField(path: RangePath, label: string, help?: string) {
  const { min, max } = rangeOf(path)
  const input = h('input', {
    type: 'number',
    class: 'num',
    min,
    max,
    step: 1,
    onchange: () => {
      const value = Math.round(input.valueAsNumber)
      if (Number.isFinite(value)) write(path, Math.min(max, Math.max(min, value)))
    }
  })
  onState(({ settings }) => {
    if (document.activeElement !== input) input.value = String(read(settings, path))
  })
  return h('label', { class: 'row' }, h('span', {}, label, ...note(help)), input)
}

export const section = (title: string, ...children: Child[]) => h('section', {}, h('h2', {}, title), ...children)

export const sensitivityRows = () => {
  const s = (key: keyof Settings['sensitivity'], label: string) =>
    slider(`sensitivity.${key}`, label, { step: 0.05 })
  return [
    s('yaw', '左右の向き'), s('pitch', '上下の向き'), s('roll', '首のかしげ'), s('position', '頭の位置'), s('body', '体のひねり・肩'),
    s('blink', 'まばたき'), s('brow', '眉'), s('mouth', '口（カメラ）'), s('gaze', '視線')
  ]
}

export const smoothingRows = () => {
  const s = (key: keyof Settings['smoothing'], label: string) =>
    slider(`smoothing.${key}`, label, { step: 0.05 })
  return [s('head', '頭'), s('body', '体'), s('face', '表情'), s('hands', '手と腕')]
}

/** 基準姿勢のリセットと、その結果表示 */
export function neutralControl() {
  const result = h('small', { role: 'status' })
  const button = h('button', { class: 'primary', onclick: () => void window.bridge.invoke('neutral:reset') }, '基準姿勢をリセット')
  onState(({ settings, runtime }) => {
    const { neutralState, neutral } = runtime
    button.disabled = neutralState === 'collecting'
    result.textContent =
      neutralState === 'collecting'
        ? '正面を向いたまま、力を抜いてください…'
        : neutralState === 'failed'
          ? `できませんでした。${trackingSource(settings).neutralHint}`
          : neutral
            ? '設定済み。正面を向いた無表情の状態で押し直せます。'
            : '未設定。顔が映ると自動で設定されます。'
  })
  return h('div', { class: 'row' }, result, button)
}
