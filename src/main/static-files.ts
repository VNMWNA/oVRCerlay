import { isAbsolute, join, relative } from 'node:path'

/** 画面のファイルとして配ってよい種類 */
export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
}

/** URL のパスを、root の中のファイルの場所に直す。読めないパスは 400、root の外を指すものは 403 を返す */
export function locate(root: string, encodedPath: string): string | 400 | 403 {
  let file: string
  try {
    file = join(root, decodeURIComponent(encodedPath))
  } catch {
    return 400
  }
  const inside = relative(root, file)
  return !inside || inside.startsWith('..') || isAbsolute(inside) ? 403 : file
}
