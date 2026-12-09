import { choice, deviceChoice, h, onState, section, slider, toggle } from '../../ui/form.ts'

export function lipsyncTab() {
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
