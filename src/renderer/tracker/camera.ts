import { FaceLandmarker, FilesetResolver, HandLandmarker, PoseLandmarker } from '@mediapipe/tasks-vision'
import type { MotionFrame, PreviewPoints } from '../../shared/motion.ts'
import { decomposeFaceMatrix } from '../../shared/rotation.ts'
import type { Settings } from '../../shared/settings.ts'
import { bodyFrom, handsFrom } from './body.ts'
import { HandMatcher } from './hand-match.ts'

type TrackingSettings = Settings['tracking']
type VisionFileset = Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>

const asset = (path: string) => new URL(`../mediapipe/${path}`, location.href).href

/** 口元・目・輪郭など、キャリブレーション画面に描く代表点 */
const FACE_POINTS = [10, 152, 234, 454, 1, 33, 133, 159, 145, 362, 263, 386, 374, 61, 291, 13, 14, 70, 105, 107, 336, 334, 300]
const POSE_POINTS = [11, 12, 13, 14, 15, 16]

export interface CameraOutput {
  motion(frame: MotionFrame): void
  preview(points: PreviewPoints): void
  stats(stats: { fps: number; inferenceMs: number; faceDetected: boolean }): void
  ended(message: string): void
}

/**
 * カメラ映像を 1 コマずつ認識して数値だけを出力する。
 * <video> 要素を使わず、MediaStreamTrackProcessor から受け取ったコマを推論後すぐ破棄する。
 * キャリブレーション画面で直接映像を開けない環境 (連携カメラ等) に限り、確認済みウィンドウ向けにプレビュー画像を中継する。
 */
export class CameraTracker {
  wantPreview = false
  private readonly output: CameraOutput
  private vision: VisionFileset | null = null
  private face: FaceLandmarker | null = null
  private pose: PoseLandmarker | null = null
  private hands: HandLandmarker | null = null
  private delegate: 'GPU' | 'CPU' | null = null
  private track: MediaStreamTrack | null = null
  private reader: ReadableStreamDefaultReader<VideoFrame> | null = null
  private lastTimestamp = 0
  private previewCanvas: OffscreenCanvas | null = null
  private previewCtx: OffscreenCanvasRenderingContext2D | null = null
  private previewImage = false
  private encodingPreview = false
  private lastPreviewImageAt = 0

  constructor(output: CameraOutput) {
    this.output = output
  }

  set wantPreviewImage(value: boolean) {
    this.previewImage = value
    if (!value) this.releasePreview()
  }

  /** 中継が終わったら、縮小コピーに最後のコマを残さない */
  private releasePreview() {
    if (this.previewCanvas) this.previewCanvas.width = this.previewCanvas.height = 0
    this.previewCanvas = this.previewCtx = null
  }

  async start(settings: TrackingSettings, isCurrent: () => boolean) {
    await this.prepareModels(settings)
    if (!isCurrent()) return
    const [width, height] = settings.resolution.split('x').map(Number)
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        ...(settings.cameraId && { deviceId: { exact: settings.cameraId } }),
        width: { ideal: width! },
        height: { ideal: height! },
        frameRate: { ideal: settings.cameraFps }
      }
    })
    const track = stream.getVideoTracks()[0]
    if (!track || !isCurrent()) {
      stream.getTracks().forEach((t) => t.stop())
      if (!track) throw new Error('映像がありません')
      return
    }
    this.track = track
    track.addEventListener('ended', () => {
      if (this.track === track) this.output.ended('カメラとの接続が切れました')
    })
    // 推論が間に合わないときは古いコマを捨て、遅延をためない
    const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader()
    this.reader = reader
    void this.loop(reader, settings)
  }

  stop() {
    this.track?.stop()
    this.track = null
    void this.reader?.cancel().catch(() => {})
    this.reader = null
    this.encodingPreview = false
    this.releasePreview()
  }

  private releaseModels() {
    for (const model of [this.face, this.pose, this.hands]) {
      try {
        model?.close()
      } catch (error) {
        console.error(error)
      }
    }
    this.face = this.pose = this.hands = null
  }

  private async prepareModels(settings: TrackingSettings) {
    if (this.delegate !== settings.delegate) {
      this.releaseModels()
      this.delegate = settings.delegate
    }
    this.vision ??= await FilesetResolver.forVisionTasks(asset('wasm'))
    const base = (file: string) => ({
      baseOptions: { modelAssetPath: asset(`models/${file}`), delegate: settings.delegate },
      runningMode: 'VIDEO' as const
    })
    this.face ??= await FaceLandmarker.createFromOptions(this.vision, {
      ...base('face_landmarker.task'),
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true
    })
    // 手の追跡は腕の向きに Pose を使う
    if (settings.pose || settings.hands) {
      this.pose ??= await PoseLandmarker.createFromOptions(this.vision, { ...base('pose_landmarker_lite.task'), numPoses: 1 })
    }
    if (settings.hands) {
      this.hands ??= await HandLandmarker.createFromOptions(this.vision, { ...base('hand_landmarker.task'), numHands: 2 })
    }
    if (!settings.pose && !settings.hands) {
      this.pose?.close()
      this.pose = null
    }
    if (!settings.hands) {
      this.hands?.close()
      this.hands = null
    }
  }

  /** キャリブレーション直接映像が使えないときだけ、VideoFrame 破棄前に縮小コピーして非同期 JPEG 化する */
  private capturePreviewImage(
    image: VideoFrame,
    facePoints: [number, number][],
    posePoints: [number, number][],
    now: number
  ): boolean {
    if (!this.previewImage || this.encodingPreview || now - this.lastPreviewImageAt < 65) return false
    const srcW = image.displayWidth || image.codedWidth
    const srcH = image.displayHeight || image.codedHeight
    if (!srcW || !srcH) return false
    const scale = Math.min(1, 640 / Math.max(srcW, srcH))
    const w = Math.max(2, Math.round(srcW * scale))
    const h = Math.max(2, Math.round(srcH * scale))
    if (!this.previewCanvas || this.previewCanvas.width !== w || this.previewCanvas.height !== h) {
      this.previewCanvas = new OffscreenCanvas(w, h)
      this.previewCtx = this.previewCanvas.getContext('2d')
    }
    if (!this.previewCtx) return false
    this.previewCtx.drawImage(image, 0, 0, w, h)
    this.encodingPreview = true
    this.lastPreviewImageAt = now
    void this.previewCanvas
      .convertToBlob({ type: 'image/jpeg', quality: 0.72 })
      .then((blob) => blob.arrayBuffer())
      .then((buf) => {
        if (this.wantPreview && this.previewImage) {
          this.output.preview({ face: facePoints, pose: posePoints, image: new Uint8Array(buf) })
        }
      })
      .catch(() => {})
      .finally(() => {
        this.encodingPreview = false
      })
    return true
  }

  private async loop(reader: ReadableStreamDefaultReader<VideoFrame>, settings: TrackingSettings) {
    const minInterval = 1000 / settings.cameraFps - 4
    // 30fps 時は 2 コマに 1 回 (=15Hz)、15fps 時は毎コマ (=15Hz) で体と手を更新し応答性を保つ
    const bodyStride = settings.cameraFps <= 15 ? 1 : 2
    let count = 0
    let spent = 0
    let frames = 0
    let since = performance.now()
    let previous = 0
    let body: MotionFrame['body'] = null
    let hands: Pick<MotionFrame, 'leftHand' | 'rightHand'> = { leftHand: null, rightHand: null }
    let posePoints: [number, number][] = []
    const matcher = new HandMatcher()

    while (reader === this.reader) {
      const { value: image, done } = await reader.read().catch(() => ({ value: undefined, done: true }))
      if (!image) {
        if (!done) continue
        if (reader === this.reader) this.output.ended('カメラとの接続が切れました')
        return
      }
      try {
        if (reader !== this.reader || !this.face) return
        const now = performance.now()
        if (now - previous < minInterval) continue
        previous = now
        // VIDEO モードは時刻が必ず増えている必要がある
        const timestamp = (this.lastTimestamp = Math.max(now, this.lastTimestamp + 1))
        const aspect = image.displayWidth / image.displayHeight || 1

        const result = this.face.detectForVideo(image, timestamp)
        const landmarks = result.faceLandmarks[0]
        const matrix = result.facialTransformationMatrixes[0]
        let face: MotionFrame['face'] = null
        if (landmarks && matrix) {
          const shapes: Record<string, number> = {}
          const cats = result.faceBlendshapes[0]?.categories
          if (cats) {
            for (let i = 0; i < cats.length; i++) {
              const c = cats[i]!
              shapes[c.categoryName] = c.score
            }
          }
          face = { ...decomposeFaceMatrix(matrix.data), shapes }
        }

        if ((this.pose || this.hands) && count++ % bodyStride === 0) {
          const pose = this.pose?.detectForVideo(image, timestamp)
          const points = pose?.landmarks[0]
          const world = pose?.worldLandmarks[0]
          body = points && world && settings.pose ? bodyFrom(points, world, aspect) : null
          posePoints = points ? POSE_POINTS.map((i) => [points[i]!.x, points[i]!.y]) : []
          const found = this.hands?.detectForVideo(image, timestamp)
          hands = found ? handsFrom(matcher, points, world, found, aspect, now) : { leftHand: null, rightHand: null }
        }

        this.output.motion({ face, body, ...hands })
        if (this.wantPreview) {
          const facePoints: [number, number][] = landmarks ? FACE_POINTS.map((i) => [landmarks[i]!.x, landmarks[i]!.y]) : []
          if (!this.capturePreviewImage(image, facePoints, posePoints, now)) {
            this.output.preview({ face: facePoints, pose: posePoints })
          }
        }

        frames++
        spent += performance.now() - now
        if (now - since > 500) {
          this.output.stats({ fps: (frames * 1000) / (now - since), inferenceMs: spent / frames, faceDetected: face !== null })
          frames = spent = 0
          since = now
        }
      } catch (error) {
        // 壊れた認識モデルを、次に開始するときまで使い回さない
        this.releaseModels()
        if (reader === this.reader) this.output.ended(`認識処理が停止しました: ${error instanceof Error ? error.message : error}`)
        return
      } finally {
        image.close()
      }
    }
  }
}
