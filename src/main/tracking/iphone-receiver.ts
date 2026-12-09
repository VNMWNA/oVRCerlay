import { randomInt, timingSafeEqual } from 'node:crypto'
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { hostname, networkInterfaces } from 'node:os'
import { isRecord } from '../../shared/guards.ts'
import type { MotionFrame } from '../../shared/motion.ts'
import type { IphoneStatus } from '../../shared/state.ts'
import { parseMotion } from '../validate.ts'

const MAX_PACKET_BYTES = 32 * 1024
const STALE_TIMEOUT_MS = 2000
const STATS_INTERVAL_MS = 500
const CONFIG_INTERVAL_MS = 1000
const DISCOVER_WINDOW_MS = 1000
const DISCOVER_MAX_PER_WINDOW = 10
/** この時間内に違うコードがこの種類だけ届いたら、時間が過ぎるまで新しい接続を受け付けない */
const WRONG_PIN_WINDOW_MS = 60_000
const WRONG_PIN_MAX = 10
const WRONG_PIN_ERROR = '違うコードが続けて届いたため、新しい接続を止めています。1分ほどで再開します'

export interface IphoneReceiverConfig {
  active: boolean
  port: number
  pin: string
  pose: boolean
  hands: boolean
  fps: number
}

export const IPHONE_MODES = ['arkit', 'vision', 'vision-front', 'vision-back'] as const
export type IphoneMode = (typeof IPHONE_MODES)[number]

export interface IphoneReceiverOptions {
  onMotion: (frame: MotionFrame) => void
  onStatus: (status: IphoneStatus) => void
  onModeChange?: (mode: IphoneMode) => void
  bindHost?: string
  staleTimeoutMs?: number
  wrongPinWindowMs?: number
}

export const IPHONE_OFF: IphoneStatus = {
  state: 'off',
  error: '',
  deviceName: '',
  addresses: [],
  port: 39540,
  pin: '',
  faceDetected: false,
  fps: 0,
  inferenceMs: 0,
  hasBody: false,
  hasHands: false
}

export const generateIphonePin = () => randomInt(0, 1_000_000).toString().padStart(6, '0')

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/** 同一 LAN から接続できる可能性が高い IPv4 アドレスを優先順で返す (macOS / Windows 共通) */
export function localIpv4Addresses(): string[] {
  const ranked: { addr: string; rank: number }[] = []
  const seen = new Set<string>()
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (!entries) continue
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal || seen.has(info.address)) continue
      seen.add(info.address)
      const addr = info.address
      const linkLocal = addr.startsWith('169.254.')
      const privateLan =
        addr.startsWith('192.168.') ||
        addr.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(addr)
      const preferredIface = /^(en\d+|wi-?fi|ethernet|イーサネット)/i.test(name)
      const rank = (linkLocal ? 10 : privateLan ? 0 : 5) + (preferredIface ? 0 : 2)
      ranked.push({ addr, rank })
    }
  }
  ranked.sort((a, b) => a.rank - b.rank || a.addr.localeCompare(b.addr))
  return ranked.map((r) => r.addr)
}

export class IphoneReceiver {
  private readonly onMotion: (frame: MotionFrame) => void
  private readonly onStatus: (status: IphoneStatus) => void
  private readonly onModeChange?: (mode: IphoneMode) => void
  private readonly bindHost: string
  private readonly staleTimeoutMs: number
  private readonly wrongPinWindowMs: number

  private socket: Socket | null = null
  private boundPort = 0
  private failedPort: number | null = null
  private config: IphoneReceiverConfig = { active: false, port: 39540, pin: '', pose: true, hands: false, fps: 60 }
  private status: IphoneStatus = { ...IPHONE_OFF }
  private remote: { address: string; port: number } | null = null
  private lastMode: IphoneMode | '' = ''
  private lastSeq = -1
  private lastPacketAt = 0
  private lastConfigSentAt = 0
  private framesSinceReport = 0
  private reportSince = 0
  private lastInferenceMs = 0
  private watchdog: NodeJS.Timeout | undefined
  private discoverWindowStart = 0
  private discoverCount = 0
  /** 古いコードを送り続ける iPhone で止まらないよう、回数ではなく種類を数える */
  private readonly wrongPins = new Set<string>()
  private wrongPinSince = 0

  constructor(options: IphoneReceiverOptions) {
    this.onMotion = options.onMotion
    this.onStatus = options.onStatus
    this.onModeChange = options.onModeChange
    this.bindHost = options.bindHost ?? '0.0.0.0'
    this.staleTimeoutMs = options.staleTimeoutMs ?? STALE_TIMEOUT_MS
    this.wrongPinWindowMs = options.wrongPinWindowMs ?? WRONG_PIN_WINDOW_MS
  }

  get currentStatus(): IphoneStatus {
    return this.status
  }

  get listeningPort(): number {
    return this.boundPort
  }

  get currentMode(): IphoneMode | '' {
    return this.lastMode
  }

  sync(next: IphoneReceiverConfig) {
    const prev = this.config
    this.config = { ...next }
    if (!next.active) {
      this.failedPort = null
      this.stop()
      return
    }
    const portChanged = prev.port !== next.port
    if (portChanged || !prev.active) this.failedPort = null
    const needBind = (!this.socket && this.failedPort !== next.port) || portChanged || !prev.active
    if (needBind) {
      this.closeSocket(false)
      this.startSocket(next.port)
      return
    }
    if (prev.pin !== next.pin) {
      // PIN が再発行されたら、前の接続を解除して新しい PIN での再接続を待つ
      this.wrongPins.clear()
      this.dropClient()
      this.emitStatus({
        ...this.status,
        error: '',
        pin: next.pin,
        addresses: localIpv4Addresses()
      })
    }
    if (this.remote && (prev.pose !== next.pose || prev.hands !== next.hands || prev.fps !== next.fps)) {
      this.sendConfig(this.remote)
    }
  }

  stop() {
    this.closeSocket(true)
    this.remote = null
    this.lastSeq = -1
    this.lastPacketAt = 0
    this.framesSinceReport = 0
    const off: IphoneStatus = {
      ...IPHONE_OFF,
      port: this.config.port,
      pin: this.config.pin,
      addresses: localIpv4Addresses()
    }
    if (this.status.state !== 'off' || this.status.error !== '' || this.status.pin !== off.pin || this.status.port !== off.port) {
      this.emitStatus(off)
    }
  }

  private startSocket(port: number) {
    const socket = createSocket('udp4')
    this.socket = socket
    this.wrongPins.clear()
    this.remote = null
    this.lastSeq = -1
    this.lastPacketAt = 0
    this.framesSinceReport = 0

    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (this.socket !== socket) return
      this.failedPort = port
      const message =
        error.code === 'EADDRINUSE'
          ? `ポート ${port} は他のアプリが使用中です。別のポート番号に変更してください`
          : `iPhone 受信を開始できません: ${error.message}`
      this.closeSocket(false)
      this.emitStatus({
        ...IPHONE_OFF,
        state: 'error',
        error: message,
        port,
        pin: this.config.pin,
        addresses: localIpv4Addresses()
      })
    })

    socket.on('listening', () => {
      if (this.socket !== socket) return
      this.failedPort = null
      this.boundPort = socket.address().port
      this.startWatchdog()
      this.emitStatus({
        ...IPHONE_OFF,
        state: 'waiting',
        port: this.boundPort,
        pin: this.config.pin,
        addresses: localIpv4Addresses()
      })
    })

    socket.on('message', (buf, rinfo) => {
      if (this.socket !== socket) return
      this.handleMessage(buf, rinfo)
    })

    try {
      socket.bind(port, this.bindHost)
    } catch (error) {
      this.closeSocket(false)
      this.emitStatus({
        ...IPHONE_OFF,
        state: 'error',
        error: `iPhone 受信を開始できません: ${error instanceof Error ? error.message : String(error)}`,
        port,
        pin: this.config.pin,
        addresses: localIpv4Addresses()
      })
    }
  }

  private closeSocket(notifyPause: boolean) {
    clearInterval(this.watchdog)
    this.watchdog = undefined
    const sock = this.socket
    const peer = this.remote
    this.socket = null
    this.boundPort = 0
    if (!sock) return
    if (notifyPause && peer) {
      const payload = Buffer.from(JSON.stringify({ v: 1, t: 'pause' }))
      try {
        sock.send(payload, peer.port, peer.address, () => {
          try {
            sock.close()
          } catch {}
        })
        return
      } catch {}
    }
    try {
      sock.close()
    } catch {}
  }

  private startWatchdog() {
    clearInterval(this.watchdog)
    this.watchdog = setInterval(() => {
      if (this.status.error === WRONG_PIN_ERROR && !this.isPinLocked()) this.emitStatus({ ...this.status, error: '' })
      if (this.status.state !== 'connected') return
      if (Date.now() - this.lastPacketAt > this.staleTimeoutMs) this.dropClient()
    }, Math.min(500, Math.max(100, this.staleTimeoutMs >> 1)))
  }

  private dropClient() {
    this.remote = null
    this.lastSeq = -1
    this.framesSinceReport = 0
    if (this.status.state === 'connected') {
      this.emitStatus({
        ...this.status,
        state: 'waiting',
        error: this.isPinLocked() ? WRONG_PIN_ERROR : '',
        deviceName: '',
        faceDetected: false,
        fps: 0,
        inferenceMs: 0,
        hasBody: false,
        hasHands: false,
        addresses: localIpv4Addresses()
      })
    }
  }

  private isPinLocked(): boolean {
    if (this.wrongPins.size > 0 && Date.now() - this.wrongPinSince >= this.wrongPinWindowMs) this.wrongPins.clear()
    return this.wrongPins.size >= WRONG_PIN_MAX
  }

  /** 接続中の iPhone は、ほかの機器が総当たりをしていても止めない */
  private checkPin(pin: unknown, rinfo: RemoteInfo): boolean {
    if (typeof pin !== 'string' || !/^\d{6}$/.test(pin) || !this.config.pin) return false
    const isCurrent = this.remote?.address === rinfo.address && this.remote.port === rinfo.port
    if (this.isPinLocked() && !isCurrent) return false
    if (safeEqual(pin, this.config.pin)) return true
    if (this.wrongPins.size === 0) this.wrongPinSince = Date.now()
    if (this.wrongPins.size < WRONG_PIN_MAX) this.wrongPins.add(pin)
    if (this.isPinLocked() && this.status.state === 'waiting' && !this.status.error) {
      this.emitStatus({ ...this.status, error: WRONG_PIN_ERROR })
    }
    return false
  }

  private handleMessage(buf: Buffer, rinfo: RemoteInfo) {
    if (buf.length === 0 || buf.length > MAX_PACKET_BYTES) return
    let parsed: unknown
    try {
      parsed = JSON.parse(buf.toString('utf8'))
    } catch {
      return
    }
    if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.t !== 'string') return

    if (parsed.t === 'discover') {
      this.handleDiscover(rinfo)
      return
    }

    // 以降のパケットはすべて 6 桁ペアリングコード一致を必須とする
    if (!this.checkPin(parsed.pin, rinfo)) return

    if (parsed.t === 'bye') {
      this.dropClient()
      return
    }
    if (parsed.t !== 'm') return

    if (typeof parsed.seq === 'number' && Number.isInteger(parsed.seq) && parsed.seq >= 0) {
      if (this.lastSeq >= 0 && parsed.seq <= this.lastSeq && this.lastSeq - parsed.seq < 1000) return
      this.lastSeq = parsed.seq
    }

    const frame = parseMotion(parsed)
    if (!frame) return
    // 起動後最初のパケットも含め、iPhone のトラッキング方式が変わったら通知する (保存済み基準姿勢との照合用)
    const mode =
      typeof parsed.mode === 'string' && (IPHONE_MODES as readonly string[]).includes(parsed.mode)
        ? (parsed.mode as IphoneMode)
        : ''
    if (mode && mode !== this.lastMode) {
      this.lastMode = mode
      this.onModeChange?.(mode)
    }
    // ARKit の rawValue (_L/_R) がそのまま届いても、oVRCerlay の Left/Right に揃える (既に正規化済みなら再構築しない)
    if (frame.face) {
      const shapes = frame.face.shapes
      let needsNormalize = false
      for (const key in shapes) {
        if (key.endsWith('_L') || key.endsWith('_R')) {
          needsNormalize = true
          break
        }
      }
      if (needsNormalize) {
        const normalized: Record<string, number> = {}
        for (const key in shapes) {
          const canonical = key.endsWith('_L')
            ? `${key.slice(0, -2)}Left`
            : key.endsWith('_R')
              ? `${key.slice(0, -2)}Right`
              : key
          normalized[canonical] = shapes[key]!
        }
        frame.face = { ...frame.face, shapes: normalized }
      }
    }
    this.onMotion(frame)

    const now = Date.now()
    const wasConnected = this.status.state === 'connected'
    const remoteChanged = !this.remote || this.remote.address !== rinfo.address || this.remote.port !== rinfo.port
    this.remote = { address: rinfo.address, port: rinfo.port }
    this.lastPacketAt = now
    this.framesSinceReport++
    if (typeof parsed.ms === 'number' && Number.isFinite(parsed.ms) && parsed.ms >= 0 && parsed.ms <= 1000) {
      this.lastInferenceMs = parsed.ms
    }

    if (!wasConnected || remoteChanged || now - this.lastConfigSentAt >= CONFIG_INTERVAL_MS) {
      this.sendConfig(this.remote)
    }

    const deviceName = typeof parsed.device === 'string' && parsed.device.trim() ? parsed.device.trim().slice(0, 64) : 'iPhone'
    if (!wasConnected) {
      this.reportSince = now
      this.framesSinceReport = 1
      const reportedFps =
        typeof parsed.fps === 'number' && Number.isFinite(parsed.fps) && parsed.fps >= 0 && parsed.fps <= 240 ? parsed.fps : 0
      this.emitStatus({
        state: 'connected',
        error: '',
        deviceName,
        addresses: localIpv4Addresses(),
        port: this.boundPort || this.config.port,
        pin: this.config.pin,
        faceDetected: frame.face !== null,
        fps: reportedFps,
        inferenceMs: this.lastInferenceMs,
        hasBody: frame.body !== null,
        hasHands: frame.leftHand !== null || frame.rightHand !== null
      })
      return
    }

    if (now - this.reportSince >= STATS_INTERVAL_MS) {
      const elapsed = Math.max(1, now - this.reportSince)
      const measuredFps = (this.framesSinceReport * 1000) / elapsed
      this.reportSince = now
      this.framesSinceReport = 0
      this.emitStatus({
        ...this.status,
        state: 'connected',
        error: '',
        deviceName,
        faceDetected: frame.face !== null,
        fps: measuredFps,
        inferenceMs: this.lastInferenceMs,
        hasBody: frame.body !== null,
        hasHands: frame.leftHand !== null || frame.rightHand !== null
      })
    }
  }

  private handleDiscover(rinfo: RemoteInfo) {
    if (!this.socket) return
    const now = Date.now()
    if (now - this.discoverWindowStart > DISCOVER_WINDOW_MS) {
      this.discoverWindowStart = now
      this.discoverCount = 0
    }
    if (++this.discoverCount > DISCOVER_MAX_PER_WINDOW) return
    // ペアリングコードは絶対に返さない
    const reply = Buffer.from(
      JSON.stringify({
        v: 1,
        t: 'hello',
        host: hostname().slice(0, 64),
        port: this.boundPort || this.config.port,
        platform: process.platform
      })
    )
    try {
      this.socket.send(reply, rinfo.port, rinfo.address)
    } catch {}
  }

  private sendConfig(target: { address: string; port: number }) {
    if (!this.socket) return
    this.lastConfigSentAt = Date.now()
    const payload = Buffer.from(
      JSON.stringify({
        v: 1,
        t: 'cfg',
        pose: this.config.pose,
        hands: this.config.hands,
        fps: this.config.fps
      })
    )
    try {
      this.socket.send(payload, target.port, target.address)
    } catch {}
  }

  private emitStatus(next: IphoneStatus) {
    this.status = next
    this.onStatus(next)
  }
}
