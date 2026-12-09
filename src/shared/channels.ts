// 画面とメインプロセスのやり取り。どの画面が何を使えるかを、ここで決める。
// プリロードで絞り、メインプロセスでも送信元ごとに確かめる。
import type { MicFrame, MotionFrame, PreviewPoints } from './motion.ts'
import type { SettingsPatch } from './settings.ts'
import type { AppState, AvatarStatus, Devices, TrackerCommand, TrackerStatus, VrmFile } from './state.ts'

export type Role = 'overlay' | 'control' | 'tracker' | 'calibration'

export interface ObsSetupRequest {
  password: string
}

export interface ObsSetupResult {
  ok: boolean
  message: string
}

/** renderer → main (応答あり) */
export interface InvokeMap {
  'state:get': () => AppState
  'settings:patch': (patch: SettingsPatch) => void
  'settings:reset': (section: 'view' | 'sensitivity' | 'shortcuts' | 'position') => void
  'vrm:choose': () => void
  'vrm:open': (path: string) => void
  'vrm:read': () => VrmFile
  'calibration:open': () => boolean
  'calibration:close': () => void
  'neutral:reset': () => void
  'expression:toggle': (name: string) => void
  'shortcuts:suspend': (suspended: boolean) => void
  'iphone:regeneratePin': () => void
  'obs:regenerateToken': () => void
  'obs:copyUrl': () => boolean
  'obs:setup': (request: ObsSetupRequest) => ObsSetupResult
}

/** renderer → main (応答なし) */
export interface SendMap {
  'overlay:drag': (phase: 'start' | 'move' | 'end') => void
  'overlay:zoom': (factor: number) => void
  'overlay:lock': () => void
  /** GPU のリセットなどで描画できなくなり、自力で戻れない */
  'overlay:lost': () => void
  'avatar:status': (status: AvatarStatus) => void
  'tracker:ready': () => void
  'tracker:status': (status: TrackerStatus) => void
  'tracker:devices': (devices: Devices) => void
  'tracker:motion': (frame: MotionFrame) => void
  'tracker:mic': (frame: MicFrame) => void
  'tracker:preview': (points: PreviewPoints) => void
  'calibration:relay': (active: boolean) => void
}

/** main → renderer */
export interface EventMap {
  state: AppState
  'vrm:changed': null
  motion: MotionFrame
  mic: MicFrame
  preview: PreviewPoints
  'tracker:command': TrackerCommand
}

export interface Bridge {
  readonly platform: NodeJS.Platform
  invoke<K extends keyof InvokeMap>(channel: K, ...args: Parameters<InvokeMap[K]>): Promise<ReturnType<InvokeMap[K]>>
  send<K extends keyof SendMap>(channel: K, ...args: Parameters<SendMap[K]>): void
  on<K extends keyof EventMap>(channel: K, listener: (payload: EventMap[K]) => void): () => void
  pathForFile(file: File): string
}

const ALL: readonly Role[] = ['overlay', 'control', 'tracker', 'calibration']

export const INVOKE: Record<keyof InvokeMap, readonly Role[]> = {
  'state:get': ALL,
  'settings:patch': ['control', 'calibration'],
  'settings:reset': ['control'],
  'vrm:choose': ['control'],
  'vrm:open': ['control', 'overlay'],
  'vrm:read': ['overlay'],
  'calibration:open': ['control'],
  'calibration:close': ['calibration'],
  'neutral:reset': ['control', 'calibration'],
  'expression:toggle': ['control'],
  'shortcuts:suspend': ['control'],
  'iphone:regeneratePin': ['control'],
  'obs:regenerateToken': ['control'],
  'obs:copyUrl': ['control'],
  'obs:setup': ['control']
}

export const SEND: Record<keyof SendMap, readonly Role[]> = {
  'overlay:drag': ['overlay'],
  'overlay:zoom': ['overlay'],
  'overlay:lock': ['overlay'],
  'overlay:lost': ['overlay'],
  'avatar:status': ['overlay'],
  'tracker:ready': ['tracker'],
  'tracker:status': ['tracker'],
  'tracker:devices': ['tracker'],
  'tracker:motion': ['tracker'],
  'tracker:mic': ['tracker'],
  'tracker:preview': ['tracker'],
  'calibration:relay': ['calibration']
}

export const EVENTS: Record<keyof EventMap, readonly Role[]> = {
  state: ALL,
  'vrm:changed': ['overlay'],
  motion: ['overlay'],
  mic: ['overlay'],
  preview: ['calibration'],
  'tracker:command': ['tracker']
}

export const allows = (table: Record<string, readonly Role[]>, channel: string, role: string | undefined) =>
  Object.hasOwn(table, channel) && (table[channel] as readonly string[]).includes(role ?? '')
