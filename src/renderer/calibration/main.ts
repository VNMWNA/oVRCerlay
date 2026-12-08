// 生身の映像を表示する唯一の画面。メインプロセスの確認ダイアログを通らないと作られない。
import type { AppState } from '../../shared/types.ts'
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

let opened = ''
async function openCamera({ settings: { tracking } }: AppState) {
  const key = `${tracking.cameraId}/${tracking.resolution}`
  if (key === opened) return
  opened = key
  const [width, height] = tracking.resolution.split('x').map(Number)
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        ...(tracking.cameraId && { deviceId: { exact: tracking.cameraId } }),
        width: { ideal: width! },
        height: { ideal: height! }
      }
    })
    video.srcObject = stream
    error.textContent = ''
  } catch (e) {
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
  if (tracker.camera === 'on') void openCamera(state)
})

bridge.on('preview', ({ face, pose }) => {
  if (!video.videoWidth) return
  canvas.width = video.videoWidth
  canvas.height = video.videoHeight
  const g = canvas.getContext('2d')!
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
  if (video.srcObject instanceof MediaStream) video.srcObject.getTracks().forEach((t) => t.stop())
})

await connect()
