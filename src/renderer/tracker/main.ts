import { cameraKey, type Settings } from '../../shared/settings.ts'
import type { TrackerCommand, TrackerStatus } from '../../shared/state.ts'
import { CameraTracker } from './camera.ts'
import { MicTracker } from './mic.ts'

const { bridge } = window
const isMac = bridge.platform === 'darwin'

let settings: Settings = (await bridge.invoke('state:get')).settings
let command: TrackerCommand = { camera: false, mic: false, preview: false, previewImage: false }

const status: TrackerStatus = {
  camera: 'off', mic: 'off', cameraKey: '', cameraError: '', micError: '', faceDetected: false, fps: 0, inferenceMs: 0, micLevel: 0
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
  private run = 0
  private failed = false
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
    this.restart()
  }

  /** 開始できなかった、または途中で切れた */
  fail() {
    this.failed = true
  }

  /** 失敗して止まっているときだけ、同じ設定で開き直す */
  retry() {
    if (this.failed && this.key) this.restart()
  }

  private restart() {
    const run = ++this.run
    const { key } = this
    this.failed = false
    this.queue = this.queue
      .then(async () => {
        this.stop()
        if (key && run === this.run) await this.start(() => run === this.run)
      })
      // ここで途切れると、以後の開始も停止も一切動かなくなる
      .catch((error: unknown) => console.error(error))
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
    cameraRunner.fail()
    report({ camera: 'error', cameraError: message, faceDetected: false, fps: 0 })
  }
})

const cameraRunner = new Runner(
  async (isCurrent) => {
    const { tracking } = settings
    report({ camera: 'starting', cameraKey: cameraKey(tracking), cameraError: '' })
    try {
      await camera.start(tracking, isCurrent)
      if (isCurrent()) void reportDevices()
    } catch (error) {
      camera.stop()
      if (!isCurrent()) return
      cameraRunner.fail()
      report({ camera: 'error', cameraError: describe(error, 'カメラ') })
    }
  },
  () => {
    camera.stop()
    report({ camera: 'off', cameraKey: '', cameraError: '', faceDetected: false, fps: 0, inferenceMs: 0 })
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
    micRunner.fail()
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
      if (!isCurrent()) return
      micRunner.fail()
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
  camera.wantPreviewImage = command.preview && command.previewImage
  mic.settings = lipsync
  cameraRunner.set(command.camera ? cameraKey(t) : '')
  micRunner.set(command.mic ? `mic:${lipsync.micId}` : '')
}

async function reportDevices() {
  const list = await navigator.mediaDevices.enumerateDevices().catch(() => null)
  if (!list) return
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
  const calibrating = next.preview && !command.preview
  command = next
  apply()
  if (calibrating) cameraRunner.retry()
})
navigator.mediaDevices.addEventListener('devicechange', () => {
  void reportDevices()
  // 抜けた機器が差し直されたら、自動でつなぎ直す
  cameraRunner.retry()
  micRunner.retry()
})

void reportDevices()
bridge.send('tracker:ready')
