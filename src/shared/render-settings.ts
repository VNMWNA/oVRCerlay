import type { Settings } from './settings.ts'

/**
 * アバターを描いて動かすのに使う設定。OBS のページに渡す設定もこれだけにする。
 * ファイルの場所・ペアリングコード・トークン・機器の ID は、ここに入れない
 */
export type RenderSettings = Pick<Settings, 'view' | 'avatar' | 'sensitivity' | 'smoothing' | 'performance'> & {
  tracking: Pick<Settings['tracking'], 'mirror' | 'linkBlink'>
  lipsync: Pick<Settings['lipsync'], 'mode'>
}

export const renderSettingsOf = (s: Settings): RenderSettings => ({
  view: s.view,
  avatar: s.avatar,
  sensitivity: s.sensitivity,
  smoothing: s.smoothing,
  performance: s.performance,
  tracking: { mirror: s.tracking.mirror, linkBlink: s.tracking.linkBlink },
  lipsync: { mode: s.lipsync.mode }
})
