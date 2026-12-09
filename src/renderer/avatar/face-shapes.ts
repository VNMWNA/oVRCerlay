// 表情の認識値と声から、口の形とまぶたの開き具合を決める
import { clamp } from '../../shared/math.ts'
import type { MicFrame } from '../../shared/motion.ts'

export interface Vowels {
  aa: number
  ih: number
  ou: number
  ee: number
  oh: number
}
export const VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'] as const
export const SILENT: Vowels = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 }

const limitVowels = (v: Vowels): Vowels => {
  const total = v.aa + v.ih + v.ou + v.ee + v.oh
  if (total <= 1) return v
  const scale = 1 / total
  return { aa: v.aa * scale, ih: v.ih * scale, ou: v.ou * scale, ee: v.ee * scale, oh: v.oh * scale }
}

export function vowelsFromCamera(delta: (name: string) => number, sensitivity: number): Vowels {
  const open = clamp(delta('jawOpen') * 1.8 * sensitivity)
  const round = clamp(Math.max(delta('mouthFunnel') * 2, delta('mouthPucker') * 1.2) * sensitivity)
  const stretch = (delta('mouthStretchLeft') + delta('mouthStretchRight')) / 2
  const smile = (delta('mouthSmileLeft') + delta('mouthSmileRight')) / 2
  const wide = clamp(Math.max(stretch * 1.5, smile * 0.6) * sensitivity)
  return limitVowels({
    aa: open * (1 - round) * (1 - wide * 0.5),
    oh: open * round,
    ou: (1 - open) * round * 0.8,
    ee: open * wide * 0.5,
    // 口を閉じた笑顔で「い」にならないよう、少し開いたときだけ効かせる
    ih: (1 - open) * wide * clamp(open * 5) * 0.6
  })
}

export function vowelsFromMic(mic: MicFrame): Vowels {
  const { level, brightness } = mic
  const dark = clamp(1 - brightness * 2.5)
  const bright = clamp((brightness - 0.6) * 2.5)
  return limitVowels({
    aa: level * (1 - dark) * (1 - bright),
    oh: level * dark * 0.7,
    ou: level * dark * 0.3,
    ee: level * bright * 0.4,
    ih: level * bright * 0.6
  })
}

/**
 * camera: 顔が見えている間はカメラ、見失ったらマイク
 * mic:    マイクが動いていればマイク、なければカメラ
 * both:   大きく開いているほうを採用
 */
export function mixVowels(mode: 'camera' | 'mic' | 'both', camera: Vowels | null, mic: Vowels | null): Vowels {
  if (!camera || !mic) return camera ?? mic ?? SILENT
  if (mode === 'camera') return camera
  if (mode === 'mic') return mic
  return limitVowels({
    aa: Math.max(camera.aa, mic.aa),
    ih: Math.max(camera.ih, mic.ih),
    ou: Math.max(camera.ou, mic.ou),
    ee: Math.max(camera.ee, mic.ee),
    oh: Math.max(camera.oh, mic.oh)
  })
}

/** まばたきの差分 → まぶたの閉じ具合。認識値は 1 まで届かないので引き伸ばす */
export const blinkAmount = (delta: number, sensitivity: number) => clamp(((delta - 0.1) / 0.4) * sensitivity)
