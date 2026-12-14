// 画面から届いた値の確認。壊れた値を、保存したりほかの画面へ配ったりしない。
import { isRecord } from '../shared/guards.ts'
import type { HandSample, MicFrame, MotionFrame, PreviewPoints, Vec3 } from '../shared/motion.ts'
import type { AvatarStatus, DeviceInfo, Devices, TrackerStatus } from '../shared/state.ts'

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const number = (v: unknown) => (isNumber(v) ? v : 0)
const text = (v: unknown, max = 300) => (typeof v === 'string' ? v.slice(0, max) : '')
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : [])
const oneOf = <T extends string>(v: unknown, values: readonly T[]): T | null => values.find((x) => x === v) ?? null

const isTuple = (v: unknown, length: number) => Array.isArray(v) && v.length === length && v.every(isNumber)
const isVec3 = (v: unknown): v is Vec3 =>
  Array.isArray(v) && v.length === 3 && isNumber(v[0]) && isNumber(v[1]) && isNumber(v[2])

function isShapes(v: unknown): v is Record<string, number> {
  if (!isRecord(v)) return false
  let count = 0
  for (const k in v) {
    if (!Object.hasOwn(v, k)) continue
    if (++count > 100 || !isNumber(v[k])) return false
  }
  return true
}

const isFace = (v: unknown): v is NonNullable<MotionFrame['face']> =>
  isRecord(v) && isNumber(v.yaw) && isNumber(v.pitch) && isNumber(v.roll) && isVec3(v.position) && isShapes(v.shapes)

const isBody = (v: unknown): v is NonNullable<MotionFrame['body']> => isRecord(v) && isNumber(v.roll) && isNumber(v.yaw)

const isHand = (v: unknown): v is HandSample =>
  isRecord(v) && Array.isArray(v.points) && (v.points.length === 0 || v.points.length === 21) && v.points.every(isVec3) && isVec3(v.upper) && isVec3(v.lower)

/** 使えない部分は、認識できなかったものとして扱う */
export function parseMotion(v: unknown): MotionFrame | null {
  if (!isRecord(v)) return null
  return {
    face: isFace(v.face) ? v.face : null,
    body: isBody(v.body) ? v.body : null,
    leftHand: isHand(v.leftHand) ? v.leftHand : null,
    rightHand: isHand(v.rightHand) ? v.rightHand : null
  }
}

export const parseMic = (v: unknown): MicFrame | null =>
  isRecord(v) && typeof v.active === 'boolean' && isNumber(v.level) && isNumber(v.brightness)
    ? { active: v.active, level: v.level, brightness: v.brightness }
    : null

const MAX_PREVIEW_IMAGE_BYTES = 512 * 1024

export function parsePreview(v: unknown): PreviewPoints | null {
  if (!isRecord(v)) return null
  const points = (p: unknown) => list(p, 100).filter((q): q is [number, number] => isTuple(q, 2))
  const result: PreviewPoints = { face: points(v.face), pose: points(v.pose) }
  if (
    v.image instanceof Uint8Array &&
    v.image.byteLength >= 4 &&
    v.image.byteLength <= MAX_PREVIEW_IMAGE_BYTES &&
    v.image[0] === 0xff &&
    v.image[1] === 0xd8
  ) {
    result.image = v.image
  }
  return result
}

const DEVICE_STATES = ['off', 'starting', 'on', 'error'] as const

export function parseTrackerStatus(v: unknown): TrackerStatus | null {
  if (!isRecord(v)) return null
  const camera = oneOf(v.camera, DEVICE_STATES)
  const mic = oneOf(v.mic, DEVICE_STATES)
  if (!camera || !mic) return null
  return {
    camera,
    mic,
    cameraKey: text(v.cameraKey, 2000),
    cameraError: text(v.cameraError),
    micError: text(v.micError),
    faceDetected: v.faceDetected === true,
    fps: number(v.fps),
    inferenceMs: number(v.inferenceMs),
    micLevel: number(v.micLevel)
  }
}

export function parseDevices(v: unknown): Devices | null {
  if (!isRecord(v)) return null
  const devices = (d: unknown) =>
    list(d, 64).flatMap((x): DeviceInfo[] => (isRecord(x) && typeof x.id === 'string' ? [{ id: text(x.id, 1000), label: text(x.label) }] : []))
  return { cameras: devices(v.cameras), mics: devices(v.mics) }
}

export function parseAvatarStatus(v: unknown): AvatarStatus | null {
  if (!isRecord(v)) return null
  const state = oneOf(v.state, ['none', 'loading', 'ready', 'error'])
  if (!state) return null
  return {
    loadId: number(v.loadId),
    state,
    name: text(v.name),
    version: text(v.version),
    error: text(v.error, 1000),
    expressions: list(v.expressions, 500).filter((n): n is string => typeof n === 'string' && n.length <= 200),
    browSupport: v.browSupport === true,
    prop: text(v.prop)
  }
}
