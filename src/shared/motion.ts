// 認識結果の形。認識する側 (Webカメラ・iPhone) と、アバターを動かす側の取り決め
export type Vec3 = [number, number, number]
export type Side = 'left' | 'right'

/** 左右の手。点は MediaPipe の 21 点で、アバター座標 (x=本人の左, y=上, z=手前) に変換済み */
export interface HandSample {
  /** 腕だけ検出した場合は空配列 */
  points: Vec3[]
  /** 肩→肘、肘→手首の向き (正規化していない) */
  upper: Vec3
  lower: Vec3
}

/** カメラ 1 コマ分の認識結果。映像そのものは含まない */
export interface MotionFrame {
  face: null | {
    /** ラジアン。yaw+ = 本人の左向き, pitch+ = 下向き, roll+ = 本人の左側が上がる */
    yaw: number
    pitch: number
    roll: number
    /** cm。x+ = 本人の左, y+ = 上, z+ = カメラ側 */
    position: Vec3
    shapes: Record<string, number>
  }
  body: null | { roll: number; yaw: number }
  leftHand: HandSample | null
  rightHand: HandSample | null
}

export interface MicFrame {
  active: boolean
  /** 0-1 */
  level: number
  /** 0 = こもった音 (お/う), 1 = 明るい音 (い/え) */
  brightness: number
}

/** キャリブレーション画面に重ねる点 (0-1 の画像座標)。直接カメラ映像を出せない環境だけ中継画像も付く */
export interface PreviewPoints {
  face: [number, number][]
  pose: [number, number][]
  image?: Uint8Array
}
