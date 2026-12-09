// 認識結果を、アバターを描く画面に配る。どの入力元から届いたものも、ここを通る
import type { MicFrame, MotionFrame } from '../../shared/motion.ts'
import type { NeutralMode } from '../../shared/neutral.ts'
import { runtime } from '../app-state.ts'
import { obsServer } from '../obs/service.ts'
import { emit } from '../windows.ts'
import { collectNeutral } from './neutral.ts'

/** mode は認識に使ったカメラ。基準姿勢と一緒に保存する */
export function onMotion(frame: MotionFrame, mode: NeutralMode | undefined) {
  if (runtime.rendering) emit('motion', frame)
  obsServer.broadcastMotion(frame)
  collectNeutral(frame, mode)
}

export function onMic(frame: MicFrame) {
  if (runtime.rendering) emit('mic', frame)
  obsServer.broadcastMic(frame)
}
