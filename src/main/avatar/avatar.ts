import { dialog } from 'electron'
import { statSync } from 'node:fs'
import { mergeSettings } from '../../shared/settings.ts'
import { runtime, store, sync } from '../app-state.ts'
import { obsServer } from '../obs/service.ts'
import { parseAvatarStatus } from '../validate.ts'
import { emit, getWindow } from '../windows.ts'
import { currentVrm, readCurrentVrm, setCurrentVrm } from './current.ts'
import { vrmPathError } from './vrm-file.ts'

/** オーバーレイに渡したファイル。続けて選ばれても、結果がどのファイルのものか分かるようにする */
const handedOver = new Map<number, string>()

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
const problemWith = (path: string) => vrmPathError(path) || (isFile(path) ? '' : `ファイルが見つかりません: ${path}`)

/** 起動時に出すファイルを決める。渡されたファイルが使えなければ、いつものアバターを出す */
export function initVrm(given: string | undefined) {
  currentVrm.path = given && !problemWith(given) ? given : store.settings.vrmPath
}

export function openVrm(path: string) {
  const error = problemWith(path)
  if (error) {
    runtime.avatar = { ...runtime.avatar, state: 'error', error }
    sync()
    return
  }
  setCurrentVrm(path)
  emit('vrm:changed', null)
  obsServer.broadcastVrm(currentVrm.id)
}

export function handOverVrm() {
  if (currentVrm.path) handedOver.set(currentVrm.id, currentVrm.path)
  return readCurrentVrm()
}

export function onAvatarStatus(value: unknown) {
  const status = parseAvatarStatus(value)
  if (!status) return
  if (status.state === 'ready') {
    runtime.expression = ''
    const vrmPath = handedOver.get(status.loadId)
    if (vrmPath) store.settings = mergeSettings(store.settings, { vrmPath })
    store.saveSoon()
  }
  if (status.state === 'ready' || status.state === 'error') {
    for (const id of handedOver.keys()) if (id < status.loadId) handedOver.delete(id)
  }
  // 次に描画を作り直すときは、最後に成功したファイルを使う
  if (status.state === 'error' && status.loadId === currentVrm.id) setCurrentVrm(store.settings.vrmPath)
  runtime.avatar = status
  sync()
}

let choosing = false

export async function chooseVrm() {
  if (choosing) return
  choosing = true
  try {
    const options: Electron.OpenDialogOptions = {
      title: 'VRM ファイルを選択',
      filters: [{ name: 'VRM アバター', extensions: ['vrm'] }],
      properties: ['openFile'],
      ...(store.settings.vrmPath && { defaultPath: store.settings.vrmPath })
    }
    const parent = getWindow('control')
    const { filePaths } = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options))
    if (filePaths[0]) openVrm(filePaths[0])
  } finally {
    choosing = false
  }
}
