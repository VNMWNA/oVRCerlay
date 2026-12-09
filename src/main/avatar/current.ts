import type { VrmFile } from '../../shared/state.ts'
import { readVrm } from './vrm-file.ts'

/**
 * 読み込み中か、表示中のファイル。読み込みに成功するまで設定には保存しない。
 * OBS のページはアプリを再起動しても残るため、番号は前回の起動と重ならない値から始める
 */
export const currentVrm = { id: Date.now(), path: '' }

export function setCurrentVrm(path: string) {
  currentVrm.id++
  currentVrm.path = path
}

export async function readCurrentVrm(): Promise<VrmFile> {
  const { id, path } = currentVrm
  if (!path) return { id, data: null, error: '' }
  try {
    return { id, data: await readVrm(path), error: '' }
  } catch (error) {
    return { id, data: null, error: error instanceof Error ? error.message : String(error) }
  }
}
