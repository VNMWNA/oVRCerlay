// 頭の向きの計算。角度はすべて YXZ オイラー角 (yaw=Y, pitch=X, roll=Z) のラジアン
import { clamp } from './math.ts'
import type { Vec3 } from './motion.ts'

export type Quat = [x: number, y: number, z: number, w: number]

/** YXZ オイラー角 (yaw=Y, pitch=X, roll=Z) → 単位クォータニオン */
export function quatFromEulerYXZ(yaw: number, pitch: number, roll: number): Quat {
  const cy = Math.cos(yaw * 0.5)
  const sy = Math.sin(yaw * 0.5)
  const cp = Math.cos(pitch * 0.5)
  const sp = Math.sin(pitch * 0.5)
  const cr = Math.cos(roll * 0.5)
  const sr = Math.sin(roll * 0.5)
  return [
    sp * cy * cr + cp * sy * sr,
    cp * sy * cr - sp * cy * sr,
    cp * cy * sr - sp * sy * cr,
    cp * cy * cr + sp * sy * sr
  ]
}

function decomposeRotationYXZ(
  r00: number, r20: number, r02: number, r10: number, r11: number, r12: number, r22: number
): { yaw: number; pitch: number; roll: number } {
  const pitch = Math.asin(clamp(-r12, -1, 1))
  if (Math.abs(r12) < 0.9999) {
    return { pitch, yaw: Math.atan2(r02, r22), roll: Math.atan2(r10, r11) }
  }
  // ジンバルロック近傍 (|pitch| ≈ 90°) では atan2(0, 0) を避けて yaw に寄せる
  return { pitch, yaw: Math.atan2(-r20, r00), roll: 0 }
}

export function eulerFromQuatYXZ([x, y, z, w]: Quat): { yaw: number; pitch: number; roll: number } {
  const r00 = 1 - 2 * (y * y + z * z)
  const r10 = 2 * (x * y + z * w)
  const r20 = 2 * (x * z - y * w)
  const r02 = 2 * (x * z + y * w)
  const r11 = 1 - 2 * (x * x + z * z)
  const r12 = 2 * (y * z - x * w)
  const r22 = 1 - 2 * (x * x + y * y)
  return decomposeRotationYXZ(r00, r20, r02, r10, r11, r12, r22)
}

/** a^* * b (単位クォータニオン a の逆回転を左から掛ける) */
export function quatInvMul([ax, ay, az, aw]: Quat, [bx, by, bz, bw]: Quat): Quat {
  const ix = -ax
  const iy = -ay
  const iz = -az
  const iw = aw
  return [
    iw * bx + ix * bw + iy * bz - iz * by,
    iw * by - ix * bz + iy * bw + iz * bx,
    iw * bz + ix * by - iy * bx + iz * bw,
    iw * bw - ix * bx - iy * by - iz * bz
  ]
}

/** 単位クォータニオン q の逆回転でベクトル v を回す */
export function rotateVecByInvQuat([qx, qy, qz, qw]: Quat, [vx, vy, vz]: Vec3): Vec3 {
  const ix = -qx
  const iy = -qy
  const iz = -qz
  const tx = 2 * (iy * vz - iz * vy)
  const ty = 2 * (iz * vx - ix * vz)
  const tz = 2 * (ix * vy - iy * vx)
  return [
    vx + qw * tx + (iy * tz - iz * ty),
    vy + qw * ty + (iz * tx - ix * tz),
    vz + qw * tz + (ix * ty - iy * tx)
  ]
}

/** 列優先 4x4 行列 (MediaPipe の facialTransformationMatrix) を YXZ オイラー角と位置に分解 */
export function decomposeFaceMatrix(m: ArrayLike<number>): { yaw: number; pitch: number; roll: number; position: Vec3 } {
  const s0 = Math.hypot(m[0]!, m[1]!, m[2]!) || 1
  const s1 = Math.hypot(m[4]!, m[5]!, m[6]!) || 1
  const s2 = Math.hypot(m[8]!, m[9]!, m[10]!) || 1
  const angles = decomposeRotationYXZ(
    m[0]! / s0,
    m[2]! / s0,
    m[8]! / s2,
    m[1]! / s0,
    m[5]! / s1,
    m[9]! / s2,
    m[10]! / s2
  )
  return { ...angles, position: [m[12]!, m[13]!, m[14]!] }
}
