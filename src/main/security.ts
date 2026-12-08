import { app, protocol, session, systemPreferences, type WebContents } from 'electron'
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

type MacMediaKind = 'camera' | 'microphone'
const MAC_MEDIA_KIND: Record<string, MacMediaKind | undefined> = { video: 'camera', audio: 'microphone' }
let mediaAccessQueue = Promise.resolve()

/** macOS の許可ダイアログが重ならないよう、要求だけは直列にする */
function askMediaAccess(kind: MacMediaKind) {
  const request = mediaAccessQueue.then(() => systemPreferences.askForMediaAccess(kind))
  mediaAccessQueue = request.then(
    () => undefined,
    () => undefined
  )
  return request
}

function macMediaKinds(types: readonly string[]) {
  return [
    ...new Set(
      types.flatMap((type) => {
        const kind = MAC_MEDIA_KIND[type]
        return kind ? [kind] : []
      })
    )
  ]
}

/** 同期の権限チェック。mediaType 未指定 (enumerateDevices 等) は、いずれかが許可済みなら通す */
function hasMacMediaAccess(types: readonly string[]) {
  const kinds = macMediaKinds(types)
  if (kinds.length === 0) {
    return (
      systemPreferences.getMediaAccessStatus('camera') === 'granted' ||
      systemPreferences.getMediaAccessStatus('microphone') === 'granted'
    )
  }
  return kinds.every((kind) => systemPreferences.getMediaAccessStatus(kind) === 'granted')
}

/** macOS のカメラ/マイク権限を確認し、未定なら利用者に尋ねる */
async function ensureMacMediaAccess(types: readonly string[]) {
  const kinds = macMediaKinds(types)
  if (kinds.length === 0) return false
  for (const kind of kinds) {
    const status = systemPreferences.getMediaAccessStatus(kind)
    if (status === 'granted') continue
    if (status !== 'not-determined') return false
    if (!(await askMediaAccess(kind))) return false
  }
  return true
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
    if (permission !== 'media' || !mayUseMedia(contents, types)) return callback(false)
    if (process.platform !== 'darwin') return callback(true)
    void ensureMacMediaAccess(types).then(
      (granted) => callback(granted),
      () => callback(false)
    )
  })
  ses.setPermissionCheckHandler((contents, permission, _origin, details) => {
    const types = details.mediaType ? [details.mediaType] : []
    if (permission !== 'media' || !mayUseMedia(contents, types)) return false
    if (process.platform !== 'darwin') return true
    return hasMacMediaAccess(types)
  })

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
