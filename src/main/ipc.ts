// 画面から届くやり取りの一覧。どの画面に何を許すかは shared/channels.ts で決める
import { ipcMain } from 'electron'
import { allows, INVOKE, SEND, type InvokeMap, type SendMap } from '../shared/channels.ts'
import { toggleExpression } from './actions.ts'
import { getState, sync } from './app-state.ts'
import { chooseVrm, handOverVrm, onAvatarStatus, openVrm } from './avatar/avatar.ts'
import { closeCalibration, onPreview, openCalibration, setRelay } from './calibration.ts'
import { copyObsUrl, setupObs } from './obs/service.ts'
import { dragOverlay, zoomOverlay } from './overlay/pointer.ts'
import { recoverOverlay } from './overlay/window.ts'
import { pageUrl } from './security.ts'
import { patchSettings, regenerateIphonePin, regenerateObsToken, resetSettings } from './settings/patch.ts'
import { suspendShortcuts } from './shortcuts.ts'
import { startNeutral } from './tracking/neutral.ts'
import { onTrackerDevices, onTrackerMic, onTrackerMotion, onTrackerReady, onTrackerStatus } from './tracking/tracker.ts'
import { roleOf } from './windows.ts'

/** 想定したページの、いちばん外側のフレームから届いたか */
function isTrusted(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, table: Parameters<typeof allows>[0], channel: string) {
  const role = roleOf(event.sender)
  const frame = event.senderFrame
  return role !== undefined && allows(table, channel, role) && frame !== null && frame.parent === null && frame.url === pageUrl(role)
}

type InvokeHandlers = {
  [K in keyof InvokeMap]: (...args: Parameters<InvokeMap[K]>) => ReturnType<InvokeMap[K]> | Promise<ReturnType<InvokeMap[K]>>
}

/** 画面が結果を待つもの */
const invokeHandlers: InvokeHandlers = {
  'state:get': getState,
  'settings:patch': patchSettings,
  'settings:reset': resetSettings,
  'vrm:choose': chooseVrm,
  'vrm:open': (path) => openVrm(String(path)),
  'vrm:read': handOverVrm,
  'calibration:open': openCalibration,
  'calibration:close': closeCalibration,
  'neutral:reset': startNeutral,
  'expression:toggle': toggleExpression,
  'shortcuts:suspend': (suspended) => {
    suspendShortcuts(suspended)
    sync()
  },
  'iphone:regeneratePin': regenerateIphonePin,
  'obs:regenerateToken': regenerateObsToken,
  'obs:copyUrl': copyObsUrl,
  'obs:setup': setupObs
}

/** 画面が送るだけのもの */
const sendHandlers: SendMap = {
  'overlay:drag': dragOverlay,
  'overlay:zoom': zoomOverlay,
  'overlay:lock': () => patchSettings({ overlay: { locked: true } }),
  'overlay:lost': recoverOverlay,
  'avatar:status': onAvatarStatus,
  'tracker:ready': onTrackerReady,
  'tracker:status': onTrackerStatus,
  'tracker:devices': onTrackerDevices,
  'tracker:motion': onTrackerMotion,
  'tracker:mic': onTrackerMic,
  'tracker:preview': onPreview,
  'calibration:relay': setRelay
}

type Handler = (...args: unknown[]) => unknown

export function registerIpc() {
  for (const [channel, fn] of Object.entries(invokeHandlers) as [string, Handler][]) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrusted(event, INVOKE, channel)) throw new Error(`${channel} は許可されていません`)
      return fn(...args)
    })
  }
  for (const [channel, fn] of Object.entries(sendHandlers) as [string, Handler][]) {
    ipcMain.on(channel, (event, ...args) => {
      if (isTrusted(event, SEND, channel)) fn(...args)
    })
  }
}
