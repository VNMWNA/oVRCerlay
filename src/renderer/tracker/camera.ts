import {
  FaceLandmarker, FilesetResolver, HandLandmarker, PoseLandmarker, type HandLandmarkerResult, type NormalizedLandmark
} from '@mediapipe/tasks-vision'
import { decomposeFaceMatrix } from '../../shared/motion.ts'
import type { Settings } from '../../shared/settings.ts'
import type { HandSample, MotionFrame, PreviewPoints, Vec3 } from '../../shared/types.ts'

type TrackingSettings = Settings['tracking']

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
 * <video> 要素を使わず、MediaStreamTrackProcessor から受け取ったコマを推論後すぐ破棄するため、
 * 映像が画面に描かれる経路も、保存される経路も存在しない。
 */
export class CameraTracker {
  wantPreview = false
  private readonly output: CameraOutput
  private face: FaceLandmarker | null = null
  private pose: PoseLandmarker | null = null
  private hands: HandLandmarker | null = null
  private delegate: 'GPU' | 'CPU' | null = null
  private track: MediaStreamTrack | null = null
  private reader: ReadableStreamDefaultReader<VideoFrame> | null = null
  private lastTimestamp = 0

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
    const vision = await FilesetResolver.forVisionTasks(asset('wasm'))
    const base = (file: string) => ({
      baseOptions: { modelAssetPath: asset(`models/${file}`), delegate: settings.delegate },
      runningMode: 'VIDEO' as const
    })
    this.face ??= await FaceLandmarker.createFromOptions(vision, {
      ...base('face_landmarker.task'),
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true
    })
    // 手の追跡は腕の向きに Pose を使う
    if (settings.pose || settings.hands) {
      this.pose ??= await PoseLandmarker.createFromOptions(vision, { ...base('pose_landmarker_lite.task'), numPoses: 1 })
    }
    if (settings.hands) {
      this.hands ??= await HandLandmarker.createFromOptions(vision, { ...base('hand_landmarker.task'), numHands: 2 })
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

  private async loop(reader: ReadableStreamDefaultReader<VideoFrame>, settings: TrackingSettings) {
    const minInterval = 1000 / settings.cameraFps - 4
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
        const face = landmarks && matrix
          ? {
              ...decomposeFaceMatrix(matrix.data),
              shapes: Object.fromEntries((result.faceBlendshapes[0]?.categories ?? []).map((c) => [c.categoryName, c.score]))
            }
          : null

        // 体と手は変化が穏やかなので 2 コマに 1 回で足りる
        if (this.pose && count++ % 2 === 0) {
          const pose = this.pose.detectForVideo(image, timestamp)
          const points = pose.landmarks[0]
          const world = pose.worldLandmarks[0]
          body = points && world && settings.pose ? bodyFrom(points, world, aspect) : null
          posePoints = points ? POSE_POINTS.map((i) => [points[i]!.x, points[i]!.y]) : []
          const found = this.hands?.detectForVideo(image, timestamp)
          hands = {
            leftHand: points && world && found ? handFrom('left', points, world, found, aspect) : null,
            rightHand: points && world && found ? handFrom('right', points, world, found, aspect) : null
          }
        }

        this.output.motion({ face, body, ...hands })
        if (this.wantPreview) {
          this.output.preview({ face: landmarks ? FACE_POINTS.map((i) => [landmarks[i]!.x, landmarks[i]!.y]) : [], pose: posePoints })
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
  if (Math.min(l.visibility, r.visibility) < 0.5 || outside) return null
  const across = sub(toAvatar(world[11]!), toAvatar(world[12]!))
  return {
    roll: Math.atan2(-(l.y - r.y), (l.x - r.x) * aspect),
    yaw: Math.atan2(-across[2], across[0])
  }
}

function handFrom(
  side: 'left' | 'right',
  points: NormalizedLandmark[],
  world: World,
  found: HandLandmarkerResult,
  aspect: number
): HandSample | null {
  // 認識結果の左右ラベルは鏡像かどうかで入れ替わるため、姿勢推定の手首に近いほうを選ぶ
  const gap = (hand: NormalizedLandmark[], wrist: NormalizedLandmark) =>
    Math.hypot((hand[0]!.x - wrist.x) * aspect, hand[0]!.y - wrist.y)
  const own = points[ARM[side].wrist]!
  const other = points[ARM[side === 'left' ? 'right' : 'left'].wrist]!
  const hand = found.landmarks
    .map((h, i) => ({ own: gap(h, own), other: gap(h, other), points: found.worldLandmarks[i]! }))
    .filter((h) => h.own < 0.25 && h.own <= h.other)
    .sort((a, b) => a.own - b.own)[0]
  if (!hand) return null
  const joint = (name: 'shoulder' | 'elbow' | 'wrist') => toAvatar(world[ARM[side][name]]!)
  return {
    // 画像上の点は奥行きの縮尺が合わず、手の向きや指の曲がりが歪む。実寸の点から求める
    points: hand.points.map(toAvatar),
    upper: sub(joint('elbow'), joint('shoulder')),
    lower: sub(joint('wrist'), joint('elbow'))
  }
}
