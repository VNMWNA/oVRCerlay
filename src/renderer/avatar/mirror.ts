import type { HandSample, MotionFrame, Vec3 } from '../../shared/motion.ts'

const SIDE = /(Left|Right)$/
const swapSide = (name: string) => name.replace(SIDE, (s) => (s === 'Left' ? 'Right' : 'Left'))
const flipX = ([x, y, z]: Vec3): Vec3 => [-x, y, z]

const mirrorHand = (h: HandSample | null): HandSample | null =>
  h && { points: h.points.map(flipX), upper: flipX(h.upper), lower: flipX(h.lower) }

/** 鏡のように左右を入れ替える */
export function mirrorFrame(f: MotionFrame): MotionFrame {
  let mirroredShapes: Record<string, number> | undefined
  if (f.face) {
    mirroredShapes = {}
    const src = f.face.shapes
    // mouthLeft/mouthRight も含め、末尾の Left/Right を入れ替えればよい
    for (const k in src) mirroredShapes[swapSide(k)] = src[k]!
  }
  return {
    face: f.face && {
      yaw: -f.face.yaw,
      pitch: f.face.pitch,
      roll: -f.face.roll,
      position: flipX(f.face.position),
      shapes: mirroredShapes!
    },
    body: f.body && { roll: -f.body.roll, yaw: -f.body.yaw },
    leftHand: mirrorHand(f.rightHand),
    rightHand: mirrorHand(f.leftHand)
  }
}
