import type { MotionFrame } from '../../shared/motion.ts'
import { averageNeutral, type NeutralMode } from '../../shared/neutral.ts'
import { runtime, store, sync } from '../app-state.ts'

const FRAMES = 20
const TIMEOUT_MS = 4000
const RETRY_MS = 5000

let samples: MotionFrame[] = []
/** 集めている認識結果の出どころ */
let sampleMode: NeutralMode | undefined
let timer: NodeJS.Timeout | undefined
/** 自動設定に失敗したあと、次に試してよい時刻 */
let retryAt = 0

const hasTrackingFeed = () =>
  store.settings.tracking.source === 'iphone'
    ? runtime.iphone.state === 'connected'
    : runtime.tracker.camera === 'on'

export function startNeutral() {
  clearTimeout(timer)
  samples = []
  runtime.neutralState = hasTrackingFeed() ? 'collecting' : 'failed'
  if (runtime.neutralState === 'collecting') timer = setTimeout(finishNeutral, TIMEOUT_MS)
  sync()
}

/** 途中でカメラが止まったら、失敗とは扱わずにやめる */
export function cancelNeutral() {
  if (runtime.neutralState !== 'collecting') return
  clearTimeout(timer)
  samples = []
  runtime.neutralState = 'idle'
}

/** カメラが変わると表情の基準値も変わるので、次に顔が映ったときに取り直す */
export function discardNeutral() {
  cancelNeutral()
  if (store.neutral === null) return
  store.neutral = null
  store.saveSoon()
}

function finishNeutral() {
  clearTimeout(timer)
  const neutral = averageNeutral(samples)
  samples = []
  runtime.neutralState = neutral ? 'idle' : 'failed'
  if (neutral) {
    store.neutral = sampleMode ? { ...neutral, mode: sampleMode } : neutral
    store.saveSoon()
  } else {
    retryAt = Date.now() + RETRY_MS
  }
  sync()
}

export function collectNeutral(frame: MotionFrame, mode: NeutralMode | undefined) {
  if (!frame.face) return
  if (runtime.neutralState === 'collecting') {
    samples.push(frame)
    sampleMode = mode
    if (samples.length >= FRAMES) finishNeutral()
  } else if (!store.neutral && hasTrackingFeed() && Date.now() > retryAt) {
    // 初回は顔が映った時点の姿勢を仮の基準にする
    startNeutral()
  }
}
