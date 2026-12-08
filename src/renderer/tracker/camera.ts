import {
  FaceLandmarker, FilesetResolver, HandLandmarker, PoseLandmarker, type HandLandmarkerResult, type NormalizedLandmark
} from '@mediapipe/tasks-vision'
import { solveTwoBoneArm, type ArmSide } from '../../shared/arm-ik.ts'
import { clamp, decomposeFaceMatrix } from '../../shared/motion.ts'
import type { Settings } from '../../shared/settings.ts'
import type { HandSample, MotionFrame, PreviewPoints, Vec3 } from '../../shared/types.ts'

type TrackingSettings = Settings['tracking']
type VisionFileset = Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>

const asset = (path: string) => new URL(`../mediapipe/${path}`, location.href).href

/** 口元・目・輪郭など、キャリブレーション画面に描く代表点 */
const FACE_POINTS = [10, 152, 234, 454, 1, 33, 133, 159, 145, 362, 263, 386, 374, 61, 291, 13, 14, 70, 105, 107, 336, 334, 300]
const POSE_POINTS = [11, 12, 13, 14, 15, 16]

// Pose Landmarker の番号 (Left/Right は本人から見た左右)
const ARM = { left: { shoulder: 11, elbow: 13, wrist: 15 }, right: { shoulder: 12, elbow: 14, wrist: 16 } } as const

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
  wantPreviewImage = false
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
  private encodingPreview = false
  private lastPreviewImageAt = 0

  constructor(output: CameraOutput) {
    this.output = output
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
    if (!this.wantPreviewImage || this.encodingPreview || now - this.lastPreviewImageAt < 65) return false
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
        if (this.wantPreview && this.wantPreviewImage) {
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
          hands = found ? handsFrom(points, world, found, aspect) : { leftHand: null, rightHand: null }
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

/** 画像座標 (x 右, y 下, z 奥) → アバター座標 (x 本人の左, y 上, z 手前) */
const toAvatar = (p: { x: number; y: number; z: number }): Vec3 => [p.x, -p.y, -p.z]
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]

type World = { x: number; y: number; z: number; visibility: number }[]

function bodyFrom(points: NormalizedLandmark[], world: World, aspect: number): MotionFrame['body'] {
  const [l, r] = [points[11]!, points[12]!]
  // 画面の外にある肩の位置は推測でしかないので使わない。左右だけは、カメラに近いと少しはみ出すのが普通なので許す
  const outside = [l, r].some((p) => p.y < 0 || p.y > 1 || p.x < -0.1 || p.x > 1.1)
  const dx = (l.x - r.x) * aspect
  if (Math.min(l.visibility, r.visibility) < 0.5 || outside || dx < 0.05) return null
  const across = sub(toAvatar(world[11]!), toAvatar(world[12]!))
  return {
    roll: Math.atan2(-(l.y - r.y), dx),
    yaw: Math.atan2(-across[2], across[0])
  }
}

function handsFrom(
  points: NormalizedLandmark[] | undefined,
  world: World | undefined,
  found: HandLandmarkerResult,
  aspect: number
): Pick<MotionFrame, 'leftHand' | 'rightHand'> {
  const count = found.landmarks.length
  if (count === 0) return { leftHand: null, rightHand: null }

  const leftPoseWrist = points?.[ARM.left.wrist]
  const rightPoseWrist = points?.[ARM.right.wrist]
  const leftWristOk = Boolean(leftPoseWrist && leftPoseWrist.visibility >= 0.3)
  const rightWristOk = Boolean(rightPoseWrist && rightPoseWrist.visibility >= 0.3)
  const torsoCenterX =
    points && points[11]!.visibility >= 0.35 && points[12]!.visibility >= 0.35
      ? (points[11]!.x + points[12]!.x) * 0.5
      : 0.5

  const dist2d = (h: NormalizedLandmark[], p: NormalizedLandmark) =>
    Math.hypot((h[0]!.x - p.x) * aspect, h[0]!.y - p.y)

  // 2 本の手が同じ側に奪い合わないよう 1 対 1 で割り当てる
  let leftIdx = -1
  let rightIdx = -1
  const maxWristGap = 0.42

  if (count >= 2 && leftWristOk && rightWristOk) {
    const d0L = dist2d(found.landmarks[0]!, leftPoseWrist!)
    const d0R = dist2d(found.landmarks[0]!, rightPoseWrist!)
    const d1L = dist2d(found.landmarks[1]!, leftPoseWrist!)
    const d1R = dist2d(found.landmarks[1]!, rightPoseWrist!)
    if (d0L + d1R <= d0R + d1L) {
      if (d0L < maxWristGap) leftIdx = 0
      if (d1R < maxWristGap) rightIdx = 1
    } else {
      if (d1L < maxWristGap) leftIdx = 1
      if (d0R < maxWristGap) rightIdx = 0
    }
  } else {
    let bestL = Infinity
    let bestR = Infinity
    for (let i = 0; i < count; i++) {
      const h = found.landmarks[i]!
      const dL = leftWristOk ? dist2d(h, leftPoseWrist!) : Infinity
      const dR = rightWristOk ? dist2d(h, rightPoseWrist!) : Infinity
      let side: ArmSide
      let score: number
      if (Math.min(dL, dR) < maxWristGap) {
        side = dL <= dR ? 'left' : 'right'
        score = Math.min(dL, dR)
      } else {
        // 姿勢の手首が見えない (カメラに近い等) ときは体中心の左右で推定する (非ミラー画像では x 大 = 本人の左)
        side = h[0]!.x >= torsoCenterX ? 'left' : 'right'
        score = 0.5 + Math.abs(h[0]!.x - torsoCenterX)
      }
      if (side === 'left' && score < bestL) {
        bestL = score
        leftIdx = i
      } else if (side === 'right' && score < bestR) {
        bestR = score
        rightIdx = i
      }
    }
  }

  return {
    leftHand: leftIdx >= 0 ? buildHandSample('left', found.landmarks[leftIdx]!, found.worldLandmarks[leftIdx]!, points, world, aspect) : null,
    rightHand: rightIdx >= 0 ? buildHandSample('right', found.landmarks[rightIdx]!, found.worldLandmarks[rightIdx]!, points, world, aspect) : null
  }
}

function buildHandSample(
  side: ArmSide,
  hand2d: NormalizedLandmark[],
  handWorld: { x: number; y: number; z: number }[],
  points: NormalizedLandmark[] | undefined,
  world: World | undefined,
  aspect: number
): HandSample {
  const s = side === 'left' ? 1 : -1
  const hw = hand2d[0]!
  const ls = points?.[11]
  const rs = points?.[12]
  const shouldersOk = Boolean(ls && rs && world && Math.min(ls.visibility, rs.visibility) >= 0.4)

  let shoulderWidthM = 0.36
  let shoulderSpan = 0.32 * aspect
  let shoulder2dX = 0.5 + 0.16 * s
  let shoulder2dY = 0.8

  if (shouldersOk && ls && rs && world) {
    const across = sub(toAvatar(world[11]!), toAvatar(world[12]!))
    shoulderWidthM = clamp(Math.hypot(across[0], across[1], across[2]), 0.25, 0.55)
    shoulderSpan = Math.max(0.08, Math.hypot((ls.x - rs.x) * aspect, ls.y - rs.y))
    const ownSh = points![ARM[side].shoulder]!
    shoulder2dX = ownSh.x
    shoulder2dY = ownSh.y
  }

  const metersPerScreen = shoulderWidthM / shoulderSpan
  const upperLen = 0.82 * shoulderWidthM
  const lowerLen = 0.74 * shoulderWidthM
  const armLen = upperLen + lowerLen

  // 2D HandLandmarker の鋭い手首位置を、肩幅スケールで実寸の肩相対座標 (X, Y) へ変換
  const dx = (hw.x - shoulder2dX) * aspect * metersPerScreen
  const dy = -(hw.y - shoulder2dY) * metersPerScreen

  // 手のひらの見かけの大きさからカメラ側への突き出し (Z) を推定 (傾きに強い max(長さ, 幅*1.15))
  const palmLen2d = Math.hypot((hand2d[9]!.x - hw.x) * aspect, hand2d[9]!.y - hw.y)
  const palmWid2d = Math.hypot((hand2d[5]!.x - hand2d[17]!.x) * aspect, hand2d[5]!.y - hand2d[17]!.y)
  const handSpan2d = Math.max(palmLen2d, palmWid2d * 1.15)
  const ratio = clamp(handSpan2d / Math.max(0.02, 0.24 * shoulderSpan), 0.65, 2.2)
  const scaleDz = clamp(0.16 * armLen + (1 - 1 / ratio) * 1.55 * shoulderWidthM, -0.05 * armLen, 0.88 * armLen)

  // Pose の手首 Z と手サイズ奥行きを融合し、Pose 単体の大きな奥行きノイズを抑える
  let dz = scaleDz
  const poseWrist2d = points?.[ARM[side].wrist]
  if (shouldersOk && world && poseWrist2d && poseWrist2d.visibility >= 0.35) {
    const poseDz = toAvatar(world[ARM[side].wrist]!)[2] - toAvatar(world[ARM[side].shoulder]!)[2]
    const wPose = clamp((poseWrist2d.visibility - 0.35) / 0.45, 0, 0.6)
    dz = poseDz * wPose + scaleDz * (1 - wPose)
  }
  dz = clamp(dz, -0.12 * armLen, 0.9 * armLen)

  // 肘が画面内に鮮明に映っているときだけ観測肘をスイベル方向としてブレンドし、画面外なら自然な 2 ボーン IK だけで解く
  let observedElbow: Vec3 | null = null
  let elbowConfidence = 0
  const elbow2d = points?.[ARM[side].elbow]
  if (shouldersOk && world && elbow2d) {
    const inFrame = elbow2d.y >= 0 && elbow2d.y <= 0.96 && elbow2d.x >= -0.05 && elbow2d.x <= 1.05
    if (inFrame && elbow2d.visibility >= 0.35) {
      elbowConfidence = clamp((elbow2d.visibility - 0.35) / 0.45, 0, 0.8)
      const ex = (elbow2d.x - shoulder2dX) * aspect * metersPerScreen
      const ey = -(elbow2d.y - shoulder2dY) * metersPerScreen
      const ez = toAvatar(world[ARM[side].elbow]!)[2] - toAvatar(world[ARM[side].shoulder]!)[2]
      observedElbow = [ex, ey, ez]
    }
  }

  const solved = solveTwoBoneArm({
    side,
    shoulder: [0, 0, 0],
    wrist: [dx, dy, dz],
    upperLength: upperLen,
    lowerLength: lowerLen,
    observedElbow,
    elbowConfidence
  })

  return {
    // 画像上の点は奥行きの縮尺が合わず、手の向きや指の曲がりが歪む。実寸の点から求める
    points: handWorld.map(toAvatar),
    upper: solved.upper,
    lower: solved.lower
  }
}
