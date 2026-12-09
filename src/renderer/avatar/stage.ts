import { AmbientLight, DirectionalLight, PerspectiveCamera, Scene, WebGLRenderer } from 'three'
import { clamp } from '../../shared/math.ts'
import type { RenderSettings } from '../../shared/render-settings.ts'
import type { Avatar } from './avatar.ts'
import type { MotionDriver } from './motion-driver.ts'

/**
 * 描画の上限を守るための、次に描く時刻。
 * モニターの更新間隔と割り切れなくても平均が上限に揃うよう、前回の予定に足していく。大きく遅れたら今から数え直す
 */
export const nextDue = (due: number, now: number, interval: number) => (due + interval > now ? due : now) + interval

export interface StageOptions {
  canvas: HTMLCanvasElement
  driver: MotionDriver
  getSettings: () => RenderSettings
  getExpression: () => string
  shouldRun: () => boolean
  clearWhenStopped?: boolean
  onContextLost?: () => void
  onContextRestored?: () => void
}

/** デスクトップオーバーレイと OBS ブラウザソースで共通の Three.js 描画ステージ */
export class AvatarStage {
  readonly renderer: WebGLRenderer
  readonly scene = new Scene()
  readonly camera = new PerspectiveCamera(22, 1, 0.05, 50)
  private readonly sun = new DirectionalLight(0xffffff)
  private readonly ambient = new AmbientLight(0xffffff)
  private readonly opts: StageOptions

  avatar: Avatar | null = null
  private canvasSize = ''
  private request = 0
  /** 再開した直後は 0 */
  private previous = 0
  private due = 0
  private contextLost = false

  constructor(opts: StageOptions) {
    this.opts = opts
    // 半透明の縁が白や黒ににじまないよう、乗算済みアルファのまま合成に渡す
    this.renderer = new WebGLRenderer({
      canvas: opts.canvas,
      alpha: true,
      premultipliedAlpha: true,
      antialias: true,
      stencil: false
    })
    this.renderer.setClearColor(0x000000, 0)
    this.sun.position.set(0.6, 1.2, 2)
    this.scene.add(this.sun, this.ambient)

    opts.canvas.addEventListener('webglcontextlost', (e) => {
      // preventDefault しないと WebGL コンテキストは自力復帰できない
      e.preventDefault()
      this.contextLost = true
      this.updateLoop()
      opts.onContextLost?.()
    })
    opts.canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false
      this.canvasSize = ''
      this.layout()
      this.updateLoop()
      opts.onContextRestored?.()
    })
    addEventListener('resize', () => {
      this.layout()
      // setSize で消えた画面を、次のコマを待たずに描き直す
      if (this.request && !this.contextLost) this.renderer.render(this.scene, this.camera)
    })
  }

  setAvatar(next: Avatar | null) {
    this.avatar?.dispose()
    this.avatar = next
    if (next) {
      this.scene.add(next.root)
      next.vrm.springBoneManager?.reset()
    }
    this.layout()
    this.updateLoop()
  }

  layout() {
    const { view, performance: perf } = this.opts.getSettings()
    const width = Math.max(1, innerWidth)
    const height = Math.max(1, innerHeight)
    const ratio = devicePixelRatio * perf.pixelRatio
    const size = `${width}x${height}@${ratio}`
    // setSize は画面を消すので、ちらつかないよう変わったときだけ呼ぶ
    if (size !== this.canvasSize) {
      this.canvasSize = size
      this.renderer.setPixelRatio(ratio)
      this.renderer.setSize(width, height)
    }
    this.opts.canvas.style.transform = view.flip ? 'scaleX(-1)' : ''

    this.sun.intensity = Math.PI * 0.75 * view.light
    this.ambient.intensity = Math.PI * 0.3 * view.light

    // 距離 1 で頭から胸までが収まる。身長に比例させ、どのモデルでも同じ構図にする
    const head = this.avatar?.headHeight ?? 1.4
    const visible = head * 0.5 * view.distance
    const distance = visible / 2 / Math.tan((this.camera.fov * Math.PI) / 360)
    this.camera.aspect = width / height
    // cm 単位で作られた巨大なモデルなどでも、描画範囲から外れないようにする
    this.camera.near = (0.05 * head) / 1.4
    this.camera.far = (50 * head) / 1.4
    this.camera.position.set(-view.offsetX * head * 0.5, head * (0.97 + view.height), distance)
    this.camera.updateProjectionMatrix()
  }

  updateLoop() {
    const run = this.opts.shouldRun() && this.avatar !== null && !this.contextLost
    if (run && !this.request) {
      this.previous = this.due = 0
      this.request = requestAnimationFrame(this.tick)
    } else if (!run && this.request) {
      cancelAnimationFrame(this.request)
      this.request = 0
      if (this.opts.clearWhenStopped && !this.contextLost) this.renderer.clear()
    } else if (!run && this.opts.clearWhenStopped && !this.contextLost) {
      this.renderer.clear()
    }
  }

  private readonly tick = (now: number) => {
    this.request = requestAnimationFrame(this.tick)
    const settings = this.opts.getSettings()
    const interval = 1000 / settings.performance.fps
    // モニターの更新間隔のゆらぎで 1 コマ飛ばさないよう、少し余裕を持たせる
    if (now < this.due - 2) return
    this.due = nextDue(this.due, now, interval)
    // 復帰直後の大きな時間差で揺れものが暴れないようにする
    const dt = clamp((now - (this.previous || now)) / 1000, 0, 0.1)
    this.previous = now
    const pose = this.opts.driver.step(dt, settings, performance.now())
    this.avatar?.update(dt, pose, this.opts.getExpression(), settings.avatar.prop)
    this.renderer.render(this.scene, this.camera)
  }
}
