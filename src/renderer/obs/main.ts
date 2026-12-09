import type { MicFrame, MotionFrame } from '../../shared/motion.ts'
import type { Neutral } from '../../shared/neutral.ts'
import { DEFAULT_SETTINGS, type Settings } from '../../shared/settings.ts'
import { Avatar } from '../avatar/avatar.ts'
import { MotionDriver } from '../avatar/motion-driver.ts'
import { AvatarStage } from '../avatar/stage.ts'
import './style.css'

interface ObsStatePayload {
  visible: boolean
  vrmId: number
  expression: string
  neutral: Neutral | null
  settings: Pick<Settings, 'view' | 'avatar' | 'tracking' | 'lipsync' | 'sensitivity' | 'smoothing' | 'performance'>
}

const token = new URLSearchParams(location.search).get('token') ?? ''
const canvas = document.querySelector('canvas')!

const driver = new MotionDriver()
let obsState: ObsStatePayload = {
  visible: false,
  vrmId: 0,
  expression: '',
  neutral: null,
  settings: {
    view: DEFAULT_SETTINGS.view,
    avatar: DEFAULT_SETTINGS.avatar,
    tracking: DEFAULT_SETTINGS.tracking,
    lipsync: DEFAULT_SETTINGS.lipsync,
    sensitivity: DEFAULT_SETTINGS.sensitivity,
    smoothing: DEFAULT_SETTINGS.smoothing,
    performance: DEFAULT_SETTINGS.performance
  }
}
let mergedSettings: Settings = { ...DEFAULT_SETTINGS }
/** 読み込みを始めた番号と、読み込みが終わった番号 */
let loadedVrmId = -1
let settledVrmId = -1
/** アプリとつながっている間だけ描く */
let connected = false
let loadingSeq = 0

const stage = new AvatarStage({
  canvas,
  driver,
  getSettings: () => mergedSettings,
  getExpression: () => obsState.expression,
  shouldRun: () => connected && obsState.visible,
  clearWhenStopped: true
})

async function loadAvatar(vrmId: number) {
  const seq = ++loadingSeq
  loadedVrmId = vrmId
  try {
    const res = await fetch(`/api/vrm?token=${encodeURIComponent(token)}&id=${vrmId}`, { cache: 'no-store' })
    if (seq !== loadingSeq) return
    if (res.status === 204) {
      settledVrmId = vrmId
      stage.setAvatar(null)
      return
    }
    if (!res.ok) return
    const data = await res.arrayBuffer()
    if (seq !== loadingSeq) return
    const next = await Avatar.load(data)
    if (seq !== loadingSeq) return next.dispose()
    settledVrmId = vrmId
    stage.setAvatar(next)
  } catch (error) {
    console.error('[obs] VRM load failed:', error)
  }
}

if (token) {
  const events = new EventSource(`/api/events?token=${encodeURIComponent(token)}`)
  events.addEventListener('state', (e) => {
    const next = JSON.parse((e as MessageEvent).data) as ObsStatePayload
    // 切れている間にアバターが変わっていたら、前のアバターは出さずに読み込みを待つ
    if (!connected && next.vrmId !== loadedVrmId) stage.setAvatar(null)
    connected = true
    obsState = next
    mergedSettings = { ...DEFAULT_SETTINGS, ...next.settings }
    stage.layout()
    stage.updateLoop()
    if (next.vrmId !== loadedVrmId) void loadAvatar(next.vrmId)
  })
  // アプリの終了や URL の再発行で切れたら、アバターを残さない。つながり直せば state が届いて元に戻る
  events.addEventListener('error', () => {
    connected = false
    // 読み込みの途中で切れたときは、つながり直したあとに読み直す
    if (settledVrmId !== loadedVrmId) loadedVrmId = -1
    stage.updateLoop()
  })
  events.addEventListener('vrm', (e) => {
    const { id } = JSON.parse((e as MessageEvent).data) as { id: number }
    void loadAvatar(id)
  })
  events.addEventListener('motion', (e) => {
    const frame = JSON.parse((e as MessageEvent).data) as MotionFrame
    driver.onMotion(frame, obsState.neutral, mergedSettings, performance.now())
  })
  events.addEventListener('mic', (e) => {
    const frame = JSON.parse((e as MessageEvent).data) as MicFrame
    driver.onMic(frame, performance.now())
  })
}

stage.layout()
