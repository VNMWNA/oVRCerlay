// どの画面がどのチャンネルを使えるか。プリロードで絞り、メインプロセスでも送信元ごとに確かめる。
import type { EventMap, InvokeMap, Role, SendMap } from './types.ts'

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
