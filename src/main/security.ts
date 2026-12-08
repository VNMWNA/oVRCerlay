import { app, protocol, session, type WebContents } from 'electron'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import type { Role } from '../shared/types.ts'

const DEV_URL = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
const ROOT = join(import.meta.dirname, '../renderer')

export const pageUrl = (role: Role) => `${DEV_URL ?? 'app://bundle'}/${role}/index.html`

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
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "connect-src 'self' blob: data:",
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
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1')

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event) => event.preventDefault())
    contents.on('will-attach-webview', (event) => event.preventDefault())
  })
}

export function installSecurity(roleOf: (contents: WebContents | null) => Role | undefined) {
  const ses = session.defaultSession

  // 外部通信の遮断 (2): アプリ内リソース以外のリクエストを取り消す (3 つ目は CSP)
  ses.webRequest.onBeforeRequest((details, callback) => {
    const { protocol: scheme, host } = new URL(details.url)
    const dev = DEV_URL !== undefined && host === new URL(DEV_URL).host
    const allowed = ['app:', 'blob:', 'data:', 'devtools:'].includes(scheme) || dev
    if (!allowed) console.warn(`外部通信を遮断しました: ${scheme}//${host}`)
    callback({ cancel: !allowed })
  })

  // カメラ/マイクに触れるのは、画面を持たない tracker と、確認後だけ存在する calibration のみ
  const mayUseMedia = (contents: WebContents | null, types: readonly string[]) => {
    const role = roleOf(contents)
    return role === 'tracker' || (role === 'calibration' && types.every((t) => t === 'video'))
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
    const file = normalize(join(ROOT, decodeURIComponent(new URL(request.url).pathname)))
    if (!file.startsWith(ROOT + sep)) return new Response(null, { status: 403 })
    try {
      return new Response(new Uint8Array(await readFile(file)), {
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
