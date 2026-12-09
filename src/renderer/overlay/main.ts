import { shortcutLabel } from '../../shared/shortcuts.ts'
import type { AppState, AvatarStatus } from '../../shared/state.ts'
import { Avatar } from '../avatar/avatar.ts'
import { MotionDriver } from '../avatar/motion-driver.ts'
import { AvatarStage } from '../avatar/stage.ts'
import { installVrmDrop } from '../ui/drop.ts'
import './style.css'

const { bridge } = window
const canvas = document.querySelector('canvas')!
const hint = document.querySelector<HTMLElement>('#hint')!
document.body.classList.toggle('mac', bridge.platform === 'darwin')

const driver = new MotionDriver()
let state: AppState = await bridge.invoke('state:get')
let lostTimer: ReturnType<typeof setTimeout> | undefined

const stage = new AvatarStage({
  canvas,
  driver,
  getSettings: () => state.settings,
  getExpression: () => state.runtime.expression,
  shouldRun: () => state.runtime.rendering,
  onContextLost: () => {
    // GPU ドライバのリセットなどで復帰しない場合だけメインプロセスに作り直しを頼む
    clearTimeout(lostTimer)
    lostTimer = setTimeout(() => bridge.send('overlay:lost'), 5000)
  },
  onContextRestored: () => clearTimeout(lostTimer)
})

// ---- アバター読み込み --------------------------------------------------------

let loadId = 0

async function loadAvatar() {
  const id = ++loadId
  let fileId = 0
  const report = (status: Partial<AvatarStatus>) => {
    const a = stage.avatar
    bridge.send('avatar:status', {
      loadId: fileId,
      state: 'none',
      name: a?.name ?? '',
      version: a?.version ?? '',
      error: '',
      expressions: a?.expressions ?? [],
      browSupport: a?.browSupport ?? false,
      prop: a?.prop?.name ?? '',
      ...status
    })
  }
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
    stage.setAvatar(next)
    report({ state: 'ready' })
  } catch (error) {
    if (id !== loadId) return
    report({ state: 'error', error: error instanceof Error ? error.message : String(error) })
  } finally {
    stage.updateLoop()
    updateHint()
  }
}

// ---- 操作 (ロック解除中のみ) --------------------------------------------------

function updateHint() {
  const { settings, runtime } = state
  document.body.classList.toggle('editing', !settings.overlay.locked)
  // 固定したあとは案内を出せないので、戻し方も先に見せておく
  const key = runtime.failedShortcuts.includes('toggleLock') ? '' : shortcutLabel(settings.shortcuts.toggleLock, bridge.platform === 'darwin')
  hint.textContent = stage.avatar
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
  if (stage.avatar && still) bridge.send('overlay:lock')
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
installVrmDrop((file) => void bridge.invoke('vrm:open', bridge.pathForFile(file)))

// ---- 同期 -------------------------------------------------------------------

bridge.on('state', (next) => {
  state = next
  stage.layout()
  stage.updateLoop()
  updateHint()
})
bridge.on('motion', (frame) => driver.onMotion(frame, state.runtime.neutral, state.settings, performance.now()))
bridge.on('mic', (frame) => driver.onMic(frame, performance.now()))
bridge.on('vrm:changed', () => void loadAvatar())

stage.layout()
updateHint()
void loadAvatar()
