import { open } from 'node:fs/promises'

const MAX_MEGABYTES = 512

/**
 * 開けないパスなら理由を、開けるなら空文字を返す。
 * ファイルの読み込みは Chromium の通信遮断の外で行われる。\\server\share のようなパスに触れるだけで
 * 外部へ接続し、Windows の認証情報まで送られうるので、ドライブ名で始まるパスしか認めない。
 */
export function vrmPathError(path: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\\/]{2}/.test(path)) return 'ネットワーク上のファイルは開けません。このPCにコピーしてから選んでください'
  const local = platform === 'win32' ? /^[a-z]:[\\/]/i.test(path) : path.startsWith('/')
  return local && /\.vrm$/i.test(path) ? '' : '.vrm ファイルを選んでください'
}

export async function readVrm(path: string): Promise<ArrayBuffer> {
  const problem = vrmPathError(path)
  if (problem) throw new Error(problem)
  const file = await open(path).catch(() => null)
  if (!file) throw new Error(`ファイルを読み込めません: ${path}`)
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new Error(`ファイルを読み込めません: ${path}`)
    if (info.size > MAX_MEGABYTES * 1024 * 1024) throw new Error(`ファイルが大きすぎます（${MAX_MEGABYTES}MBまで）`)
    const data = await file.readFile()
    if (data.toString('latin1', 0, 4) !== 'glTF') throw new Error('VRM ファイルではないか、壊れています')
    const whole = data.buffer as ArrayBuffer
    return data.byteLength === whole.byteLength ? whole : whole.slice(data.byteOffset, data.byteOffset + data.byteLength)
  } finally {
    await file.close()
  }
}
