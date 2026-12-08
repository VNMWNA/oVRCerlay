import type { Settings } from '../../shared/settings.ts'
import type { TrackerCommand, TrackerStatus } from '../../shared/types.ts'
import { CameraTracker } from './camera.ts'
import { MicTracker } from './mic.ts'

const { bridge } = window
const isMac = bridge.platform === 'darwin'

let settings: Settings = (await bridge.invoke('state:get')).settings
let command: TrackerCommand = { camera: false, mic: false, preview: false }

const status: TrackerStatus = {
  camera: 'off', mic: 'off', cameraError: '', micError: '', faceDetected: false, fps: 0, inferenceMs: 0, micLevel: 0
}
const report = (patch: Partial<TrackerStatus>) => bridge.send('tracker:status', Object.assign(status, patch))

function describe(error: unknown, device: string): string {
  const name = error instanceof DOMException ? error.name : ''
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return `選択した${device}が見つかりません`
  if (name === 'NotReadableError') return `${device}を開けません。他のアプリが使用中の可能性があります`
  if (name === 'NotAllowedError') {
    const where = isMac ? 'システム設定' : 'Windows の設定'
    return `${device}の使用が許可されていません。${where} > プライバシーとセキュリティを確認してください`
  }
  return `${device}を開始できません: ${error instanceof Error ? error.message : String(error)}`
}

/** 開始・停止・設定変更を順番に処理し、二重に開くのを防ぐ */
class Runner {
  private key = ''
  private queue = Promise.resolve()
  private readonly start: (isCurrent: () => boolean) => Promise<void>
  private readonly stop: () => void

  constructor(start: (isCurrent: () => boolean) => Promise<void>, stop: () => void) {
    this.start = start
    this.stop = stop
  }

  /** key が変わったら開き直す。空文字は停止 */
  set(key: string) {
    if (key === this.key) return
    this.key = key
    this.queue = this.queue.then(async () => {
      this.stop()
      if (key && key === this.key) await this.start(() => key === this.key)
    })
  }

  /** 失敗後に同じ条件へ set し直せるよう、現在の key だけを忘れる */
  reset() {
    this.key = ''
  }
}

// ---- カメラ -----------------------------------------------------------------

const camera = new CameraTracker({
  motion: (frame) => {
    // 初回は GPU の準備に数秒かかるので、最初の結果が出てから動作中とみなす
    if (status.camera === 'starting') report({ camera: 'on' })
    bridge.send('tracker:motion', frame)
  },
  preview: (points) => bridge.send('tracker:preview', points),
  stats: (stats) => report(stats),
  ended: (message) => {
    camera.stop()
    report({ camera: 'error', cameraError: message, faceDetected: false, fps: 0 })
  }
})

const cameraRunner = new Runner(
  async (isCurrent) => {
    report({ camera: 'starting', cameraError: '' })
    try {
      await camera.start(settings.tracking, isCurrent)
      if (isCurrent()) void reportDevices()
    } catch (error) {
      camera.stop()
      report({ camera: 'error', cameraError: describe(error, 'カメラ') })
    }
  },
  () => {
    camera.stop()
    report({ camera: 'off', cameraError: '', faceDetected: false, fps: 0, inferenceMs: 0 })
  }
)

// ---- マイク -----------------------------------------------------------------

let lastMicReport = 0
const mic = new MicTracker(
  settings.lipsync,
  (frame) => {
    bridge.send('tracker:mic', frame)
    const now = performance.now()
    if (now - lastMicReport > 100) {
      lastMicReport = now
      report({ micLevel: frame.level })
    }
  },
  () => {
    mic.stop()
    report({ mic: 'error', micError: 'マイクとの接続が切れました', micLevel: 0 })
  }
)

const micRunner = new Runner(
  async (isCurrent) => {
    report({ mic: 'starting', micError: '' })
    try {
      await mic.start(isCurrent)
      if (isCurrent()) {
        void reportDevices()
        report({ mic: 'on' })
      }
    } catch (error) {
      mic.stop()
      report({ mic: 'error', micError: describe(error, 'マイク'), micLevel: 0 })
    }
  },
  () => {
    mic.stop()
    report({ mic: 'off', micError: '', micLevel: 0 })
  }
)

// ---- 同期 -------------------------------------------------------------------

function apply() {
  const { tracking: t, lipsync } = settings
  camera.wantPreview = command.preview
  mic.settings = lipsync
  cameraRunner.set(command.camera ? JSON.stringify([t.cameraId, t.resolution, t.cameraFps, t.delegate, t.pose, t.hands]) : '')
  micRunner.set(command.mic ? `mic:${lipsync.micId}` : '')
}

async function reportDevices() {
  const list = await navigator.mediaDevices.enumerateDevices()
  const pick = (kind: MediaDeviceKind, label: string) =>
    list
      // "default" などの仮想項目は「既定のデバイス」と重複する
      .filter((d) => d.kind === kind && d.deviceId && !['default', 'communications'].includes(d.deviceId))
      .map((d, i) => ({ id: d.deviceId, label: d.label || `${label} ${i + 1}` }))
  bridge.send('tracker:devices', { cameras: pick('videoinput', 'カメラ'), mics: pick('audioinput', 'マイク') })
}

bridge.on('state', (state) => {
  settings = state.settings
  apply()
})
bridge.on('tracker:command', (next) => {
  command = next
  apply()
})
navigator.mediaDevices.addEventListener('devicechange', () => {
  void reportDevices()
  // デバイス切断で error になっていた場合のみ、再接続時に開き直す
  if (status.camera === 'error') {
    status.camera = 'off'
    cameraRunner.reset()
  }
  if (status.mic === 'error') {
    status.mic = 'off'
    micRunner.reset()
  }
  apply()
})

void reportDevices()
bridge.send('tracker:ready')
