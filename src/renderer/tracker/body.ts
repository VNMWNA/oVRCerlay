// 体と手の認識結果を、アバターの座標に直す
import type { HandLandmarkerResult, NormalizedLandmark } from '@mediapipe/tasks-vision'
import { clamp } from '../../shared/math.ts'
import type { HandSample, MotionFrame, Side, Vec3 } from '../../shared/motion.ts'
import { solveTwoBoneArm } from './arm-ik.ts'
import type { HandMatcher } from './hand-match.ts'

// Pose Landmarker の番号 (Left/Right は本人から見た左右)
const ARM = { left: { shoulder: 11, elbow: 13, wrist: 15 }, right: { shoulder: 12, elbow: 14, wrist: 16 } } as const

/** 画像座標 (x 右, y 下, z 奥) → アバター座標 (x 本人の左, y 上, z 手前) */
const toAvatar = (p: { x: number; y: number; z: number }): Vec3 => [p.x, -p.y, -p.z]
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]

type World = { x: number; y: number; z: number; visibility: number }[]

export function bodyFrom(points: NormalizedLandmark[], world: World, aspect: number): MotionFrame['body'] {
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

export function handsFrom(
  matcher: HandMatcher,
  points: NormalizedLandmark[] | undefined,
  world: World | undefined,
  found: HandLandmarkerResult,
  aspect: number,
  now: number
): Pick<MotionFrame, 'leftHand' | 'rightHand'> {
  const torsoCenterX =
    points && points[11]!.visibility >= 0.35 && points[12]!.visibility >= 0.35
      ? (points[11]!.x + points[12]!.x) * 0.5
      : 0.5
  // 認識結果の左右ラベルは鏡像かどうかで入れ替わるため、姿勢推定の手首と直前の位置から決める
  const index = matcher.match(
    found.landmarks.map((hand) => hand[0]!),
    points ? { left: points[ARM.left.wrist]!, right: points[ARM.right.wrist]! } : null,
    torsoCenterX,
    aspect,
    now
  )
  const sample = (side: Side) => {
    const hand = found.landmarks[index[side]]
    if (!hand && points) {
      // 交差時に反対の手を両腕の目標にしない
      const other = found.landmarks[index[side === 'left' ? 'right' : 'left']]?.[0]
      const wrist = points[ARM[side].wrist]!
      if (other && Math.hypot((other.x - wrist.x) * aspect, other.y - wrist.y) < 0.06) return null
    }
    return buildHandSample(side, hand, found.worldLandmarks[index[side]], points, world, aspect)
  }
  return { leftHand: sample('left'), rightHand: sample('right') }
}

function buildHandSample(
  side: Side,
  hand2d: NormalizedLandmark[] | undefined,
  handWorld: { x: number; y: number; z: number }[] | undefined,
  points: NormalizedLandmark[] | undefined,
  world: World | undefined,
  aspect: number
): HandSample | null {
  const s = side === 'left' ? 1 : -1

  const ls = points?.[11]
  const rs = points?.[12]
  const shouldersOk = Boolean(ls && rs && world && Math.min(ls.visibility, rs.visibility) >= 0.4)

  const poseWrist2d = points?.[ARM[side].wrist]
  const hw = hand2d?.[0] ?? poseWrist2d
  if (!hw) return null
  // 指が隠れても、画面端を除いた内側に確かな手首があれば同じ IK で腕を追う
  const wristVisible = hw.visibility >= 0.75 && (hw.presence === undefined || hw.presence >= 0.75)
  const wristInView = hw.x >= 0.04 && hw.x <= 0.96 && hw.y >= 0.04 && hw.y <= 0.9
  if (!hand2d && (!shouldersOk || !wristVisible || !wristInView)) return null

  let shoulderWidthM = 0.36
  let projectedShoulderM = 0.36
  let shoulderSpan = 0.32 * aspect
  let shoulder2dX = 0.5 + 0.16 * s
  let shoulder2dY = 0.8

  if (shouldersOk && ls && rs && world) {
    const across = sub(toAvatar(world[11]!), toAvatar(world[12]!))
    shoulderWidthM = clamp(Math.hypot(across[0], across[1], across[2]), 0.25, 0.55)
    // 体を斜めに向けたときの画面上の肩幅は XY 投影に縮むため、実寸の XY 成分で割って過大な伸びを防ぐ
    projectedShoulderM = clamp(Math.hypot(across[0], across[1]), shoulderWidthM * 0.35, shoulderWidthM)
    shoulderSpan = Math.max(0.08, Math.hypot((ls.x - rs.x) * aspect, ls.y - rs.y))
    const ownSh = points![ARM[side].shoulder]!
    shoulder2dX = ownSh.x
    shoulder2dY = ownSh.y
  }

  const metersPerScreen = projectedShoulderM / shoulderSpan
  const upperLen = 0.82 * shoulderWidthM
  const lowerLen = 0.74 * shoulderWidthM
  const armLen = upperLen + lowerLen

  // 画像上の手首位置を、肩幅スケールで実寸の肩相対座標 (X, Y) へ変換
  const dx = (hw.x - shoulder2dX) * aspect * metersPerScreen
  const dy = -(hw.y - shoulder2dY) * metersPerScreen

  let scaleDz = 0
  if (hand2d) {
    // 手のひらの見かけの大きさからカメラ側への突き出し (Z) を推定 (傾きに強い max(長さ, 幅*1.15))
    const palmLen2d = Math.hypot((hand2d[9]!.x - hw.x) * aspect, hand2d[9]!.y - hw.y)
    const palmWid2d = Math.hypot((hand2d[5]!.x - hand2d[17]!.x) * aspect, hand2d[5]!.y - hand2d[17]!.y)
    const handSpan2d = Math.max(palmLen2d, palmWid2d * 1.15)
    // 体を斜めに向けても手の大きさの比が狂わないよう、正面換算の肩幅と比較する
    const unprojectedShoulderSpan = shoulderWidthM / metersPerScreen
    const ratio = clamp(handSpan2d / Math.max(0.02, 0.24 * unprojectedShoulderSpan), 0.65, 2.2)
    scaleDz = clamp(0.16 * armLen + (1 - 1 / ratio) * 1.55 * shoulderWidthM, -0.05 * armLen, 0.88 * armLen)
  }

  // Pose の手首 Z と手サイズ奥行きを融合し、Pose 単体の大きな奥行きノイズを抑える
  let dz = scaleDz
  if (shouldersOk && world && poseWrist2d && poseWrist2d.visibility >= 0.35) {
    const poseDz = toAvatar(world[ARM[side].wrist]!)[2] - toAvatar(world[ARM[side].shoulder]!)[2]
    // 別の手首の深度を混ぜない。位置が一致するときは手の回転で変わる見かけの大きさへの依存を減らす
    const gap = Math.hypot((poseWrist2d.x - hw.x) * aspect, poseWrist2d.y - hw.y) / shoulderSpan
    const agreement = clamp((0.45 - gap) / 0.3)
    const wPose = hand2d ? agreement * clamp((poseWrist2d.visibility - 0.35) / 0.55, 0, 0.85) : 1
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
    points: handWorld?.map(toAvatar) ?? [],
    upper: solved.upper,
    lower: solved.lower
  }
}
