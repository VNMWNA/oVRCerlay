// 生身の映像を表示する唯一の画面。メインプロセスの確認ダイアログを通らないと作られない。
import { cameraKey, type Settings } from '../../shared/settings.ts'
import { connect, h, neutralControl, onState, section, sensitivityRows, smoothingRows } from '../ui/form.ts'
import '../ui/style.css'

const { bridge } = window

const video = h('video', { autoplay: true, playsinline: true })
video.muted = true
const canvas = h('canvas')
const preview = h('div', { class: 'preview' }, video, canvas)
const status = h('small', { role: 'status' })
const error = h('small', { class: 'warning', role: 'status' })

document.body.append(
  h(
    'div',
    { class: 'alert' },
    'カメラの実際の映像を表示しています。配信前に必ず閉じてください。',
    h('button', { class: 'primary', onclick: () => void bridge.invoke('calibration:close') }, '映像を閉じる')
  ),
  h(
    'main',
    {},
    preview,
    h(
      'div',
      { class: 'columns' },
      section('感度', ...sensitivityRows()),
      h(
        'div',
        {},
        section('基準姿勢', neutralControl(), status, error),
        section('手ブレ補正', ...smoothingRows())
      )
    )
  )
)

const stopTracks = (stream: MediaStream | null) => stream?.getTracks().forEach((t) => t.stop())

let stream: MediaStream | null = null
let opened = ''
/** 開く・閉じるたびに増える。待っている間に状況が変わったら、届いた映像は使わずに止める */
let generation = 0
let retryAt = 0
let closed = false

function stopCamera() {
  generation++
  opened = ''
  stopTracks(stream)
  stream = null
  video.srcObject = null
  canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height)
}

async function openCamera(tracking: Settings['tracking']) {
  const key = cameraKey(tracking)
  if (closed || key === opened || performance.now() < retryAt) return
  stopCamera()
  opened = key
  const id = generation
  const [width, height] = tracking.resolution.split('x').map(Number)
  try {
    const next = await navigator.mediaDevices.getUserMedia({
      video: {
        ...(tracking.cameraId && { deviceId: { exact: tracking.cameraId } }),
        width: { ideal: width! },
        height: { ideal: height! }
      }
    })
    if (id !== generation) return stopTracks(next)
    stream = next
    video.srcObject = next
    error.textContent = ''
  } catch (e) {
    if (id !== generation) return
    // 認識側の状態は定期的に届くので、少し待てば次の通知で開き直す
    opened = ''
    retryAt = performance.now() + 2000
    error.textContent = `映像を表示できません: ${e instanceof Error ? e.message : String(e)}`
  }
}

onState((state) => {
  const { tracker } = state.runtime
  preview.classList.toggle('mirror', state.settings.tracking.mirror)
  status.textContent =
    tracker.camera === 'on'
      ? tracker.faceDetected
        ? '顔を認識しています'
        : '顔が見つかりません'
      : tracker.cameraError || '認識を準備中…'
  // 認識側がカメラを開いてから同じ映像を共有する。先に開くと解像度が食い違うことがある
  const { tracking } = state.settings
  if (tracker.camera === 'on' && tracker.cameraKey === cameraKey(tracking)) void openCamera(tracking)
  else if (opened) stopCamera()
})

bridge.on('preview', ({ face, pose }) => {
  if (!stream || !video.videoWidth) return
  const g = canvas.getContext('2d')!
  if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
  } else g.clearRect(0, 0, canvas.width, canvas.height)
  const size = canvas.width / 160
  const dots = (points: [number, number][], color: string, radius: number) => {
    g.fillStyle = color
    for (const [x, y] of points) {
      g.beginPath()
      g.arc(x * canvas.width, y * canvas.height, radius, 0, Math.PI * 2)
      g.fill()
    }
  }
  dots(pose, '#ffb35c', size * 1.4)
  dots(face, '#5ee0d0', size * 0.7)
})

addEventListener('pagehide', () => {
  closed = true
  stopCamera()
})

await connect()
