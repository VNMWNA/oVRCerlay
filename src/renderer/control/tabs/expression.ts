import { EXPRESSIONS } from '../../../shared/shortcuts.ts'
import { h, onState, section } from '../../ui/form.ts'
import { resetButton } from '../reset.ts'
import { EXPRESSION_LABELS, shortcutRows } from '../shortcuts.ts'

const { bridge } = window

export function expressionTab() {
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
    section('ショートカットキー', ...shortcutRows(), h('div', { class: 'buttons' }, resetButton('shortcuts', 'キーを初期値に戻す')))
  ]
}
