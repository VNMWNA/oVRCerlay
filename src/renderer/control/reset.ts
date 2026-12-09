import { h } from '../ui/form.ts'

type Target = 'view' | 'sensitivity' | 'shortcuts' | 'position'

/** 設定の一部を初期値に戻すボタン */
export const resetButton = (target: Target, label: string) =>
  h('button', { onclick: () => void window.bridge.invoke('settings:reset', target) }, label)
