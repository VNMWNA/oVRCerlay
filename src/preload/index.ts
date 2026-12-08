import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Bridge } from '../shared/types.ts'

// どのチャンネルを使えるかは、メインプロセスが送信元ウィンドウごとに判定する
const bridge: Bridge = {
  platform: process.platform,
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  send: (channel, ...args) => ipcRenderer.send(channel, ...args),
  on: (channel, listener) => {
    ipcRenderer.on(channel, (_event, payload) => listener(payload))
  },
  pathForFile: (file) => webUtils.getPathForFile(file)
}

contextBridge.exposeInMainWorld('bridge', bridge)
