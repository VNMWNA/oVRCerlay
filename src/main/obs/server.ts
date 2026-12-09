import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname, isAbsolute, join, relative } from 'node:path'
import type { MicFrame, MotionFrame } from '../../shared/motion.ts'
import type { Settings } from '../../shared/settings.ts'
import type { AppState, ObsStatus, VrmFile } from '../../shared/state.ts'

const MAX_SSE_CLIENTS = 16
const KEEPALIVE_MS = 15_000

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
}

const OBS_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "connect-src 'self' blob: data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ')

export const OBS_OFF: ObsStatus = {
  state: 'off',
  error: '',
  url: '',
  clients: 0
}

export const generateObsToken = () => randomBytes(12).toString('hex')

/** OBS ブラウザソースへ渡す最小限の状態。ファイルパス・PIN・トークン・デバイス一覧は絶対に含めない */
export interface ObsClientState {
  visible: boolean
  vrmId: number
  expression: string
  neutral: AppState['runtime']['neutral']
  settings: Pick<Settings, 'view' | 'avatar' | 'tracking' | 'lipsync' | 'sensitivity' | 'smoothing' | 'performance'>
}

export function buildObsClientState(state: AppState, vrmId: number, visible: boolean): ObsClientState {
  const { view, avatar, tracking, lipsync, sensitivity, smoothing, performance } = state.settings
  return {
    visible,
    vrmId,
    expression: state.runtime.expression,
    neutral: state.runtime.neutral,
    settings: {
      view,
      avatar,
      // cameraId / iphonePin は除外して動きに必要な項目だけを渡す
      tracking: {
        ...tracking,
        cameraId: '',
        iphonePin: ''
      },
      lipsync: {
        ...lipsync,
        micId: ''
      },
      sensitivity,
      smoothing,
      performance
    }
  }
}

export interface ObsServerConfig {
  enabled: boolean
  port: number
  token: string
}

export interface ObsServerOptions {
  rendererRoot?: string
  getClientState: () => ObsClientState
  readVrm: () => Promise<VrmFile>
  onStatus: (status: ObsStatus) => void
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

export class ObsServer {
  private readonly rendererRoot: string
  private readonly getClientState: () => ObsClientState
  private readonly readVrm: () => Promise<VrmFile>
  private readonly onStatus: (status: ObsStatus) => void

  private server: Server | null = null
  private boundPort = 0
  private failedPort: number | null = null
  private config: ObsServerConfig = { enabled: false, port: 39550, token: '' }
  private status: ObsStatus = { ...OBS_OFF }
  private readonly clients = new Set<ServerResponse>()
  private keepalive: NodeJS.Timeout | undefined

  constructor(options: ObsServerOptions) {
    this.rendererRoot = options.rendererRoot ?? join(import.meta.dirname, '../renderer')
    this.getClientState = options.getClientState
    this.readVrm = options.readVrm
    this.onStatus = options.onStatus
  }

  get currentStatus(): ObsStatus {
    return this.status
  }

  get listeningPort(): number {
    return this.boundPort
  }

  sync(next: ObsServerConfig) {
    const prev = this.config
    this.config = { ...next }
    if (!next.enabled) {
      this.failedPort = null
      this.stop()
      return
    }
    const portChanged = prev.port !== next.port
    if (portChanged || !prev.enabled) this.failedPort = null
    const needStart = (!this.server && this.failedPort !== next.port) || portChanged || !prev.enabled
    if (needStart) {
      this.closeServer()
      this.startServer(next.port)
      return
    }
    if (prev.token !== next.token && this.server && this.boundPort > 0) {
      // トークン再発行時は古い接続を切断する
      this.closeAllClients()
      this.emitStatus({
        state: 'running',
        error: '',
        url: this.buildUrl(this.boundPort, next.token),
        clients: 0
      })
    }
  }

  stop() {
    this.closeServer()
    if (this.status.state !== 'off' || this.status.error !== '' || this.status.clients !== 0 || this.status.url !== '') {
      this.emitStatus({ ...OBS_OFF })
    }
  }

  broadcastState() {
    if (this.clients.size === 0) return
    this.broadcast('state', this.getClientState(), true)
  }

  broadcastVrm(id: number) {
    if (this.clients.size === 0) return
    this.broadcast('vrm', { id }, true)
  }

  broadcastMotion(frame: MotionFrame) {
    if (this.clients.size === 0) return
    this.broadcast('motion', frame, false)
  }

  broadcastMic(frame: MicFrame) {
    if (this.clients.size === 0) return
    this.broadcast('mic', frame, false)
  }

  private buildUrl(port: number, token: string): string {
    return `http://127.0.0.1:${port}/obs/?token=${encodeURIComponent(token)}`
  }

  private startServer(port: number) {
    const server = createServer((req, res) => {
      this.handleRequest(req, res).catch(() => res.destroy())
    })
    this.server = server

    server.on('error', (error: NodeJS.ErrnoException) => {
      if (this.server !== server) return
      this.failedPort = port
      const message =
        error.code === 'EADDRINUSE'
          ? `OBS 用ポート ${port} は他のアプリが使用中です。別のポート番号に変更してください`
          : `OBS 用ローカルサーバーを起動できません: ${error.message}`
      this.closeServer()
      this.emitStatus({
        state: 'error',
        error: message,
        url: '',
        clients: 0
      })
    })

    server.listen(port, '127.0.0.1', () => {
      if (this.server !== server) return
      this.failedPort = null
      const addr = server.address()
      this.boundPort = typeof addr === 'object' && addr ? addr.port : port
      this.startKeepalive()
      this.emitStatus({
        state: 'running',
        error: '',
        url: this.buildUrl(this.boundPort, this.config.token),
        clients: 0
      })
    })
  }

  private closeServer() {
    clearInterval(this.keepalive)
    this.keepalive = undefined
    this.closeAllClients()
    const srv = this.server
    this.server = null
    this.boundPort = 0
    if (!srv) return
    try {
      srv.close()
    } catch {}
  }

  private closeAllClients() {
    for (const res of this.clients) {
      try {
        res.end()
      } catch {}
    }
    this.clients.clear()
  }

  private startKeepalive() {
    clearInterval(this.keepalive)
    this.keepalive = setInterval(() => {
      for (const res of this.clients) {
        if (!res.writableEnded && !res.writableNeedDrain) {
          try {
            res.write(': ping\n\n')
          } catch {}
        }
      }
    }, KEEPALIVE_MS)
  }

  private isAuthorized(url: URL): boolean {
    const token = url.searchParams.get('token') ?? ''
    return Boolean(this.config.token) && safeEqual(token, this.config.token)
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse) {
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Method Not Allowed')
      return
    }
    const url = URL.parse(req.url ?? '/', 'http://127.0.0.1')
    if (!url) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad Request')
      return
    }
    const { pathname } = url

    if (pathname === '/obs') {
      res.writeHead(302, { Location: `/obs/${url.search}` })
      res.end()
      return
    }

    if (pathname === '/obs/' || pathname === '/obs/index.html') {
      if (!this.isAuthorized(url)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end('Forbidden')
        return
      }
      await this.serveFile(join(this.rendererRoot, 'obs/index.html'), method, res, true)
      return
    }

    if (pathname.startsWith('/assets/')) {
      const assetsRoot = join(this.rendererRoot, 'assets')
      let relPath: string
      try {
        relPath = decodeURIComponent(pathname.slice('/assets/'.length))
      } catch {
        res.writeHead(400)
        res.end()
        return
      }
      const target = join(assetsRoot, relPath)
      const inside = relative(assetsRoot, target)
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) {
        res.writeHead(403)
        res.end()
        return
      }
      const ext = extname(target)
      if (!Object.hasOwn(MIME, ext)) {
        res.writeHead(403)
        res.end()
        return
      }
      await this.serveFile(target, method, res, false)
      return
    }

    if (pathname === '/api/vrm') {
      if (!this.isAuthorized(url)) {
        res.writeHead(403, { 'Cache-Control': 'no-store' })
        res.end()
        return
      }
      try {
        const file = await this.readVrm()
        if (file.error) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(file.error)
          return
        }
        if (!file.data) {
          res.writeHead(204, { 'Cache-Control': 'no-store', 'X-Vrm-Id': String(file.id) })
          res.end()
          return
        }
        const body = Buffer.from(file.data)
        res.writeHead(200, {
          'Content-Type': 'model/gltf-binary',
          'Content-Length': String(body.byteLength),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Vrm-Id': String(file.id)
        })
        res.end(method === 'HEAD' ? undefined : body)
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(error instanceof Error ? error.message : String(error))
      }
      return
    }

    if (pathname === '/api/events') {
      if (!this.isAuthorized(url)) {
        res.writeHead(403, { 'Cache-Control': 'no-store' })
        res.end()
        return
      }
      if (this.clients.size >= MAX_SSE_CLIENTS) {
        res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end('Too Many Connections')
        return
      }
      req.socket.setNoDelay(true)
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      })
      res.flushHeaders()
      this.clients.add(res)
      this.updateClientCount()
      this.writeEvent(res, 'state', this.getClientState())
      res.on('close', () => {
        if (this.clients.delete(res)) this.updateClientCount()
      })
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
  }

  private async serveFile(filePath: string, method: string, res: ServerResponse, isHtml: boolean) {
    try {
      const body = await readFile(filePath)
      res.writeHead(200, {
        'Content-Type': MIME[extname(filePath)] ?? 'application/octet-stream',
        'Content-Length': String(body.byteLength),
        'Cache-Control': isHtml ? 'no-store' : 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        ...(isHtml ? { 'Content-Security-Policy': OBS_CSP } : {})
      })
      res.end(method === 'HEAD' ? undefined : body)
    } catch {
      res.writeHead(isHtml ? 503 : 404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(isHtml ? 'OBS ページが未ビルドです。npm run build を実行してください。' : 'Not Found')
    }
  }

  private writeEvent(res: ServerResponse, event: string, payload: unknown) {
    if (res.writableEnded) return
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
    } catch {}
  }

  private broadcast(event: string, payload: unknown, reliable: boolean) {
    const chunk = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const res of this.clients) {
      if (res.writableEnded) continue
      if (!reliable && res.writableNeedDrain) continue
      try {
        res.write(chunk)
      } catch {}
    }
  }

  private updateClientCount() {
    if (this.status.state !== 'running') return
    if (this.status.clients === this.clients.size) return
    this.emitStatus({ ...this.status, clients: this.clients.size })
  }

  private emitStatus(next: ObsStatus) {
    this.status = next
    this.onStatus(next)
  }
}
