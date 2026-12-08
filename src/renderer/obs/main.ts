import { AmbientLight, DirectionalLight, PerspectiveCamera, Scene, WebGLRenderer } from 'three'
import { clamp, nextDue } from '../../shared/motion.ts'
import { DEFAULT_SETTINGS, type Settings } from '../../shared/settings.ts'
import type { MicFrame, MotionFrame } from '../../shared/types.ts'
import { Avatar } from '../overlay/avatar.ts'
import { MotionDriver } from '../overlay/motion-driver.ts'
import './style.css'

interface ObsStatePayload {
  visible: boolean
  vrmId: number
  expression: string
  neutral: import('../../shared/motion.ts').Neutral | null
  settings: Pick<Settings, 'view' | 'avatar' | 'tracking' | 'lipsync' | 'sensitivity' | 'smoothing' | 'performance'>
}

const token = new URLSearchParams(location.search).get('token') ?? ''
const canvas = document.querySelector('canvas')!

const renderer = new WebGLRenderer({ canvas, alpha: true, premultipliedAlpha: true, antialias: true, stencil: false })
renderer.setClearColor(0x000000, 0)

const scene = new Scene()
const camera = new PerspectiveCamera(22, 1, 0.05, 50)
const sun = new DirectionalLight(0xffffff)
sun.position.set(0.6, 1.2, 2)
const ambient = new AmbientLight(0xffffff)
scene.add(sun, ambient)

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
let avatar: Avatar | null = null
let loadedVrmId = -1
let loadingSeq = 0
let canvasSize = ''

function layout() {
  const { view, performance: perf } = mergedSettings
  const width = Math.max(1, innerWidth)
  const height = Math.max(1, innerHeight)
  const ratio = devicePixelRatio * perf.pixelRatio
  const size = `${width}x${height}@${ratio}`
  if (size !== canvasSize) {
    canvasSize = size
    renderer.setPixelRatio(ratio)
    renderer.setSize(width, height)
  }
  canvas.style.transform = view.flip ? 'scaleX(-1)' : ''

  sun.intensity = Math.PI * 0.75 * view.light
  ambient.intensity = Math.PI * 0.3 * view.light

  const head = avatar?.headHeight ?? 1.4
  const visible = head * 0.5 * view.distance
  const distance = visible / 2 / Math.tan((camera.fov * Math.PI) / 360)
  camera.aspect = width / height
  camera.near = (0.05 * head) / 1.4
  camera.far = (50 * head) / 1.4
  camera.position.set(-view.offsetX * head * 0.5, head * (0.97 + view.height), distance)
  camera.updateProjectionMatrix()
}

let request = 0
let previous = 0
let due = 0
let contextLost = false

function tick(now: number) {
  request = requestAnimationFrame(tick)
  const interval = 1000 / mergedSettings.performance.fps
  if (now < due - 2) return
  due = nextDue(due, now, interval)
  const dt = clamp((now - (previous || now)) / 1000, 0, 0.1)
  previous = now
  const pose = driver.step(dt, mergedSettings, performance.now())
  avatar?.update(dt, pose, obsState.expression, mergedSettings.avatar.prop)
  renderer.render(scene, camera)
}

function updateLoop() {
  const run = obsState.visible && avatar !== null && !contextLost
  if (run && !request) {
    previous = due = 0
    request = requestAnimationFrame(tick)
  } else if (!run && request) {
    cancelAnimationFrame(request)
    request = 0
    if (!contextLost) renderer.clear()
  } else if (!run && !contextLost) {
    renderer.clear()
  }
}

canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault()
  contextLost = true
  updateLoop()
})
canvas.addEventListener('webglcontextrestored', () => {
  contextLost = false
  canvasSize = ''
  layout()
  updateLoop()
})

async function loadAvatar(vrmId: number) {
  const seq = ++loadingSeq
  loadedVrmId = vrmId
  try {
    const res = await fetch(`/api/vrm?token=${encodeURIComponent(token)}&id=${vrmId}`, { cache: 'no-store' })
    if (seq !== loadingSeq) return
    if (res.status === 204) {
      avatar?.dispose()
      avatar = null
      updateLoop()
      return
    }
    if (!res.ok) return
    const data = await res.arrayBuffer()
    if (seq !== loadingSeq) return
    const next = await Avatar.load(data)
    if (seq !== loadingSeq) return next.dispose()
    avatar?.dispose()
    avatar = next
    scene.add(avatar.root)
    avatar.vrm.springBoneManager?.reset()
    layout()
    updateLoop()
  } catch (error) {
    console.error('[obs] VRM load failed:', error)
  }
}

addEventListener('resize', () => {
  layout()
  if (request) renderer.render(scene, camera)
})

if (token) {
  const events = new EventSource(`/api/events?token=${encodeURIComponent(token)}`)
  events.addEventListener('state', (e) => {
    const next = JSON.parse((e as MessageEvent).data) as ObsStatePayload
    obsState = next
    mergedSettings = { ...DEFAULT_SETTINGS, ...next.settings }
    layout()
    updateLoop()
    if (next.vrmId !== loadedVrmId) void loadAvatar(next.vrmId)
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

layout()
