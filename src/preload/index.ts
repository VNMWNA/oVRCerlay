import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { allows, EVENTS, INVOKE, SEND } from '../shared/channels.ts'
import type { Bridge } from '../shared/types.ts'

// ページは <役割>/index.html に分かれている。ここで絞ったうえで、メインプロセスも送信元を確かめる
const role = location.pathname.split('/')[1]

function check(table: Parameters<typeof allows>[0], channel: string) {
  if (!allows(table, channel, role)) throw new Error(`${channel} は許可されていません`)
}

const bridge: Bridge = {
  platform: process.platform,
  invoke: async (channel, ...args) => {
    check(INVOKE, channel)
    return ipcRenderer.invoke(channel, ...args)
  },
  send: (channel, ...args) => {
    check(SEND, channel)
    ipcRenderer.send(channel, ...args)
  },
  on: (channel, listener) => {
    check(EVENTS, channel)
    const handler = (_event: unknown, payload: Parameters<typeof listener>[0]) => listener(payload)
    ipcRenderer.on(channel, handler)
    return () => void ipcRenderer.off(channel, handler)
  },
  pathForFile: (file) => {
    check(INVOKE, 'vrm:open')
    return webUtils.getPathForFile(file)
  }
}

contextBridge.exposeInMainWorld('bridge', bridge)
