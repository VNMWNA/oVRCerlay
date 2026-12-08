import { AmbientLight, DirectionalLight, PerspectiveCamera, Scene, WebGLRenderer } from 'three'
import { clamp, nextDue } from '../../shared/motion.ts'
import { shortcutLabel } from '../../shared/settings.ts'
import type { AppState, AvatarStatus } from '../../shared/types.ts'
import { Avatar } from './avatar.ts'
import { MotionDriver } from './motion-driver.ts'
import './style.css'

const { bridge } = window
const canvas = document.querySelector('canvas')!
const hint = document.querySelector<HTMLElement>('#hint')!
document.body.classList.toggle('mac', bridge.platform === 'darwin')

// 半透明の縁が白や黒ににじまないよう、乗算済みアルファのまま Windows の合成に渡す
const renderer = new WebGLRenderer({ canvas, alpha: true, premultipliedAlpha: true, antialias: true, stencil: false })
renderer.setClearColor(0x000000, 0)

const scene = new Scene()
const camera = new PerspectiveCamera(22, 1, 0.05, 50)
const sun = new DirectionalLight(0xffffff)
sun.position.set(0.6, 1.2, 2)
const ambient = new AmbientLight(0xffffff)
scene.add(sun, ambient)

const driver = new MotionDriver()
let state: AppState = await bridge.invoke('state:get')
let avatar: Avatar | null = null

// ---- 表示 -------------------------------------------------------------------

let canvasSize = ''

function layout() {
  const { view, performance: perf } = state.settings
  const width = Math.max(1, innerWidth)
  const height = Math.max(1, innerHeight)
  const ratio = devicePixelRatio * perf.pixelRatio
  const size = `${width}x${height}@${ratio}`
  // setSize は画面を消すので、ちらつかないよう変わったときだけ呼ぶ
  if (size !== canvasSize) {
    canvasSize = size
    renderer.setPixelRatio(ratio)
    renderer.setSize(width, height)
  }
  canvas.style.transform = view.flip ? 'scaleX(-1)' : ''

  sun.intensity = Math.PI * 0.75 * view.light
  ambient.intensity = Math.PI * 0.3 * view.light

  // 距離 1 で頭から胸までが収まる。身長に比例させ、どのモデルでも同じ構図にする
  const head = avatar?.headHeight ?? 1.4
  const visible = head * 0.5 * view.distance
  const distance = visible / 2 / Math.tan((camera.fov * Math.PI) / 360)
  camera.aspect = width / height
  // cm 単位で作られた巨大なモデルなどでも、描画範囲から外れないようにする
  camera.near = (0.05 * head) / 1.4
  camera.far = (50 * head) / 1.4
  camera.position.set(-view.offsetX * head * 0.5, head * (0.97 + view.height), distance)
  camera.updateProjectionMatrix()
}

// ---- 描画ループ -------------------------------------------------------------

let request = 0
/** 再開した直後は 0 */
let previous = 0
let due = 0
let contextLost = false

function tick(now: number) {
  request = requestAnimationFrame(tick)
  const interval = 1000 / state.settings.performance.fps
  // モニターの更新間隔のゆらぎで 1 コマ飛ばさないよう、少し余裕を持たせる
  if (now < due - 2) return
  due = nextDue(due, now, interval)
  // 復帰直後の大きな時間差で揺れものが暴れないようにする
  const dt = clamp((now - (previous || now)) / 1000, 0, 0.1)
  previous = now
  const pose = driver.step(dt, state.settings, performance.now())
  avatar?.update(dt, pose, state.runtime.expression, state.settings.avatar.prop)
  renderer.render(scene, camera)
}

function updateLoop() {
  const run = state.runtime.rendering && avatar !== null && !contextLost
  if (run && !request) {
    previous = due = 0
    request = requestAnimationFrame(tick)
  } else if (!run && request) {
    cancelAnimationFrame(request)
    request = 0
  }
}

// GPU ドライバのリセットなどで描画の土台だけが失われることがある。three.js が自力で復帰するので、その間は止めて待つ
let lostTimer: ReturnType<typeof setTimeout> | undefined
canvas.addEventListener('webglcontextlost', () => {
  contextLost = true
  updateLoop()
  clearTimeout(lostTimer)
  lostTimer = setTimeout(() => bridge.send('overlay:lost'), 5000)
})
canvas.addEventListener('webglcontextrestored', () => {
  clearTimeout(lostTimer)
  contextLost = false
  canvasSize = ''
  layout()
  updateLoop()
})

// ---- アバター読み込み --------------------------------------------------------

let loadId = 0

async function loadAvatar() {
  const id = ++loadId
  let fileId = 0
  const report = (status: Partial<AvatarStatus>) =>
    bridge.send('avatar:status', {
      loadId: fileId,
      state: 'none',
      name: avatar?.name ?? '',
      version: avatar?.version ?? '',
      error: '',
      expressions: avatar?.expressions ?? [],
      browSupport: avatar?.browSupport ?? false,
      prop: avatar?.prop?.name ?? '',
      ...status
    })
  try {
    const file = await bridge.invoke('vrm:read')
    if (id !== loadId) return
    fileId = file.id
    if (file.error) throw new Error(file.error)
    if (!file.data) return report({ state: 'none' })
    report({ state: 'loading' })
    const next = await Avatar.load(file.data)
    // 読み込み中に別のファイルが選ばれたら、古いほうは捨てる
    if (id !== loadId) return next.dispose()
    avatar?.dispose()
    avatar = next
    scene.add(avatar.root)
    avatar.vrm.springBoneManager?.reset()
    layout()
    report({ state: 'ready' })
  } catch (error) {
    if (id !== loadId) return
    report({ state: 'error', error: error instanceof Error ? error.message : String(error) })
  } finally {
    updateLoop()
    updateHint()
  }
}

// ---- 操作 (ロック解除中のみ) --------------------------------------------------

function updateHint() {
  const { settings, runtime } = state
  document.body.classList.toggle('editing', !settings.overlay.locked)
  // 固定したあとは案内を出せないので、戻し方も先に見せておく
  const key = runtime.failedShortcuts.includes('toggleLock') ? '' : shortcutLabel(settings.shortcuts.toggleLock, bridge.platform === 'darwin')
  hint.textContent = avatar
    ? `ドラッグで移動 / ホイールで拡大・縮小
ダブルクリックで固定 / ${key || '操作パネル'} で解除`
    : runtime.avatar.state === 'loading'
      ? '読み込み中…'
      : 'ここに .vrm ファイルをドロップ'
}

/** 直近2回の押した位置 (画面座標) */
let presses: [number, number][] = []
canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return
  presses = [...presses.slice(-1), [e.screenX, e.screenY]]
  canvas.setPointerCapture(e.pointerId)
  bridge.send('overlay:drag', 'start')
})
canvas.addEventListener('pointermove', (e) => {
  if (canvas.hasPointerCapture(e.pointerId)) bridge.send('overlay:drag', 'move')
})
canvas.addEventListener('lostpointercapture', () => bridge.send('overlay:drag', 'end'))
canvas.addEventListener('dblclick', (e) => {
  // 窓はカーソルについて動くので、素早い2回のドラッグもダブルクリックと判定されうる
  const still = presses.every(([x, y]) => Math.hypot(e.screenX - x, e.screenY - y) < 8)
  // アバターがないときに枠まで消すと、どこへドロップすればよいか分からなくなる
  if (avatar && still) bridge.send('overlay:lock')
})
addEventListener(
  'wheel',
  (e) => {
    // macOS のトラックパッドでは、ピンチが ctrlKey 付きの小さな wheel として届く
    const scale = bridge.platform === 'darwin' && e.ctrlKey ? 0.008 : 0.0006
    bridge.send('overlay:zoom', Math.exp(-e.deltaY * scale))
  },
  { passive: true }
)
function droppedFile(dt: DataTransfer | null): File | null {
  if (!dt) return null
  if (dt.files.length > 0) return dt.files[0] ?? null
  for (const item of dt.items) {
    if (item.kind === 'file') return item.getAsFile()
  }
  return null
}

addEventListener('dragenter', (e) => {
  e.preventDefault()
  document.body.classList.add('dropping')
})
addEventListener('dragover', (e) => {
  e.preventDefault()
  document.body.classList.add('dropping')
})
addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('dropping')
})
addEventListener('drop', (e) => {
  e.preventDefault()
  document.body.classList.remove('dropping')
  const file = droppedFile(e.dataTransfer)
  if (file) void bridge.invoke('vrm:open', bridge.pathForFile(file))
})

// ---- 同期 -------------------------------------------------------------------

bridge.on('state', (next) => {
  state = next
  layout()
  updateLoop()
  updateHint()
})
bridge.on('motion', (frame) => driver.onMotion(frame, state.runtime.neutral, state.settings, performance.now()))
bridge.on('mic', (frame) => driver.onMic(frame, performance.now()))
bridge.on('vrm:changed', () => void loadAvatar())
addEventListener('resize', () => {
  layout()
  // setSize で消えた画面を、次のコマを待たずに描き直す
  if (request) renderer.render(scene, camera)
})

layout()
updateHint()
void loadAvatar()
