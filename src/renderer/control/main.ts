import { installVrmDrop } from '../ui/drop.ts'
import { connect, h } from '../ui/form.ts'
import '../ui/style.css'
import { header } from './header.ts'
import { stopRecording } from './shortcuts.ts'
import { displayTab } from './tabs/display.ts'
import { expressionTab } from './tabs/expression.ts'
import { lipsyncTab } from './tabs/lipsync.ts'
import { obsTab } from './tabs/obs.ts'
import { otherTab } from './tabs/other.ts'
import { trackingTab } from './tabs/tracking.ts'

const { bridge } = window

const tabs: [label: string, children: (Node | string)[]][] = [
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

installVrmDrop((file) => void bridge.invoke('vrm:open', bridge.pathForFile(file)))

await connect()
