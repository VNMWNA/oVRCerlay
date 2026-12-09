// 生身の映像を表示する唯一の画面。メインプロセスの確認ダイアログを通らないと作られない。
import { cameraKey, type Settings } from '../../shared/settings.ts'
import { connect, h, neutralControl, onState, section, sensitivityRows, smoothingRows } from '../ui/form.ts'
import '../ui/style.css'

const { bridge } = window

const video = h('video', { autoplay: true, playsinline: true })
video.muted = true
/** iPhone 連携カメラなど、2 重に getUserMedia できないカメラ向けのフォールバック表示 */
const frameCanvas = h('canvas')
frameCanvas.hidden = true
const canvas = h('canvas')
const preview = h('div', { class: 'preview' }, video, frameCanvas, canvas)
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
let closed = false
let relayActive = false
let decodingFrame = false
let stallTimer: ReturnType<typeof setTimeout> | undefined
let giveUpTimer: ReturnType<typeof setTimeout> | undefined

function setRelay(active: boolean) {
  if (relayActive === active) return
  relayActive = active
  // display: none にすると Chromium がデコードと requestVideoFrameCallback を止めることがあるため opacity で隠す
  preview.classList.toggle('relay', active)
  frameCanvas.hidden = !active
  if (!active) frameCanvas.width = frameCanvas.height = 0
  bridge.send('calibration:relay', active)
}

function stopDirectVideo() {
  clearTimeout(stallTimer)
  stallTimer = undefined
  clearTimeout(giveUpTimer)
  giveUpTimer = undefined
  stopTracks(stream)
  stream = null
  video.srcObject = null
}

function stopCamera() {
  generation++
  opened = ''
  stopDirectVideo()
  setRelay(false)
  frameCanvas.width = frameCanvas.height = 0
  canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height)
}

/** 直接の getUserMedia が開けない・映像が流れてこないカメラ (iPhone 連携カメラ等) では認識側から中継する */
function switchToRelay(key: string) {
  if (closed || opened !== key) return
  generation++
  stopDirectVideo()
  error.textContent = ''
  setRelay(true)
}

async function openDirectStream(tracking: Settings['tracking']): Promise<MediaStream> {
  const [width, height] = tracking.resolution.split('x').map(Number)
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: {
        ...(tracking.cameraId && { deviceId: { exact: tracking.cameraId } }),
        width: { ideal: width! },
        height: { ideal: height! },
        frameRate: { ideal: tracking.cameraFps }
      }
    })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'OverconstrainedError' && tracking.cameraId) {
      return navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: tracking.cameraId } } })
    }
    throw e
  }
}

async function openCamera(tracking: Settings['tracking']) {
  const key = cameraKey(tracking)
  if (closed || key === opened) return
  stopCamera()
  opened = key
  const id = generation
  let hasDecodedFrame = false
  const directReady = () => {
    const track = stream?.getVideoTracks()[0]
    return Boolean(
      track && track.readyState === 'live' && !track.muted && video.videoWidth > 0 && video.readyState >= 2 && hasDecodedFrame
    )
  }
  const promoteDirectIfReady = () => {
    if (id !== generation || !directReady()) return
    clearTimeout(stallTimer)
    stallTimer = undefined
    clearTimeout(giveUpTimer)
    giveUpTimer = undefined
    error.textContent = ''
    // 立ち上がりの遅いカメラで一時的に中継へ逃がしていても、直接映像が流れ始めたら戻す
    if (relayActive) setRelay(false)
  }
  // 1.4 秒で直接映像が出ないときはまず中継を表示し、その後 8 秒までに開けば直接表示へ戻す
  stallTimer = setTimeout(() => {
    if (id !== generation) return
    if (directReady()) {
      promoteDirectIfReady()
      return
    }
    error.textContent = ''
    setRelay(true)
    giveUpTimer = setTimeout(() => {
      if (id === generation && !directReady()) switchToRelay(key)
    }, 6600)
  }, 1400)

  try {
    const next = await openDirectStream(tracking)
    if (id !== generation) return stopTracks(next)
    stream = next
    video.srcObject = next
    const track = next.getVideoTracks()[0]
    track?.addEventListener('ended', () => {
      if (id === generation && opened === key) switchToRelay(key)
    })
    track?.addEventListener('unmute', promoteDirectIfReady)
    if (typeof video.requestVideoFrameCallback === 'function') {
      video.requestVideoFrameCallback(() => {
        if (id !== generation) return
        hasDecodedFrame = true
        promoteDirectIfReady()
      })
    } else {
      hasDecodedFrame = true
    }
    await video.play().catch(() => {})
    if (id !== generation) return
    promoteDirectIfReady()
  } catch {
    if (id !== generation) return
    switchToRelay(key)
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

function drawLandmarks(face: [number, number][], pose: [number, number][], width: number, height: number) {
  if (!width || !height) return
  const g = canvas.getContext('2d')!
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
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
}

bridge.on('preview', ({ face, pose, image }) => {
  if (relayActive) {
    if (image && !decodingFrame) {
      decodingFrame = true
      const bytes = image instanceof Uint8Array ? image : new Uint8Array(image)
      const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: 'image/jpeg' })
      void createImageBitmap(blob)
        .then((bitmap) => {
          if (closed || !relayActive) return bitmap.close()
          if (frameCanvas.width !== bitmap.width || frameCanvas.height !== bitmap.height) {
            frameCanvas.width = bitmap.width
            frameCanvas.height = bitmap.height
          }
          frameCanvas.getContext('2d')!.drawImage(bitmap, 0, 0)
          bitmap.close()
          drawLandmarks(face, pose, frameCanvas.width, frameCanvas.height)
        })
        .catch(() => {})
        .finally(() => {
          decodingFrame = false
        })
      return
    }
    drawLandmarks(face, pose, frameCanvas.width, frameCanvas.height)
    return
  }
  if (!stream || !video.videoWidth) return
  drawLandmarks(face, pose, video.videoWidth, video.videoHeight)
})

addEventListener('pagehide', () => {
  closed = true
  stopCamera()
})

await connect()
