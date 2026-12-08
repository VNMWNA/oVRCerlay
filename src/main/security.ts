import { app, protocol, session, type WebContents } from 'electron'
import { readFile } from 'node:fs/promises'
import { extname, isAbsolute, join, relative } from 'node:path'
import type { Role } from '../shared/types.ts'

/** 開発サーバー。配布版では必ず undefined になり、以下の例外はすべて無効になる */
const DEV = app.isPackaged || !process.env.ELECTRON_RENDERER_URL ? undefined : new URL(process.env.ELECTRON_RENDERER_URL)
const DEV_ORIGINS = DEV ? [DEV.origin, DEV.origin.replace(/^http/, 'ws')] : []
const ROOT = join(import.meta.dirname, '../renderer')

export const pageUrl = (role: Role) => `${DEV?.origin ?? 'app://bundle'}/${role}/index.html`

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
}

const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  // 開発サーバーは CSS を <style> として差し込む
  `style-src 'self'${DEV ? " 'unsafe-inline'" : ''}`,
  "img-src 'self' blob: data:",
  ["connect-src 'self' blob: data:", ...DEV_ORIGINS].join(' '),
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ')

/** app.whenReady より前に呼ぶ */
export function prepareSecurity() {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }
  ])
  // 外部通信の遮断 (1): 名前解決そのものを失敗させる。
  // MediaPipe は利用統計を Google へ送ろうとするため、アプリ側で確実に止める。
  app.commandLine.appendSwitch('host-resolver-rules', ['MAP * ~NOTFOUND', ...(DEV ? [`EXCLUDE ${DEV.hostname}`] : [])].join(', '))

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event) => event.preventDefault())
    contents.on('will-attach-webview', (event) => event.preventDefault())
  })
}

function isInternal(address: string) {
  if (!URL.canParse(address)) return false
  const url = new URL(address)
  if (url.protocol === 'app:') return url.hostname === 'bundle'
  if (url.protocol === 'blob:' || url.protocol === 'data:') return true
  if (url.protocol === 'devtools:') return !app.isPackaged
  // ws: の origin は環境によって "null" になるので、自分で組み立てて比べる
  return DEV_ORIGINS.includes(`${url.protocol}//${url.host}`)
}

export function installSecurity(roleOf: (contents: WebContents | null) => Role | undefined) {
  const ses = session.defaultSession

  // 外部通信の遮断 (2): アプリ内リソース以外のリクエストを取り消す (3 つ目は CSP)
  ses.webRequest.onBeforeRequest((details, callback) => {
    const allowed = isInternal(details.url)
    if (!allowed) console.warn(`外部通信を遮断しました: ${details.url.split(/[?#]/)[0]!.slice(0, 200)}`)
    callback({ cancel: !allowed })
  })
  if (DEV) {
    // 配布版でだけ CSP 違反になる、という見落としを防ぐ
    ses.webRequest.onHeadersReceived((details, callback) =>
      callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CSP] } })
    )
  }

  // カメラ/マイクに触れるのは、画面を持たない tracker と、確認後だけ存在する calibration のみ
  const mayUseMedia = (contents: WebContents | null, types: readonly string[]) => {
    const role = roleOf(contents)
    return role === 'tracker' || (role === 'calibration' && types.length > 0 && types.every((t) => t === 'video'))
  }
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const types = 'mediaTypes' in details ? (details.mediaTypes ?? []) : []
    callback(permission === 'media' && mayUseMedia(contents, types))
  })
  ses.setPermissionCheckHandler(
    (contents, permission, _origin, details) =>
      permission === 'media' && mayUseMedia(contents, details.mediaType ? [details.mediaType] : [])
  )

  protocol.handle('app', async (request) => {
    const { hostname, pathname } = new URL(request.url)
    if (hostname !== 'bundle') return new Response(null, { status: 403 })
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
    let file: string
    try {
      file = join(ROOT, decodeURIComponent(pathname))
    } catch {
      return new Response(null, { status: 400 })
    }
    const inside = relative(ROOT, file)
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) return new Response(null, { status: 403 })
    try {
      const body = new Uint8Array(await readFile(file))
      return new Response(request.method === 'HEAD' ? null : body, {
        headers: {
          'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
          'Content-Security-Policy': CSP,
          'X-Content-Type-Options': 'nosniff'
        }
      })
    } catch {
      return new Response(null, { status: 404 })
    }
  })
}
