import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { generateIphonePin, IphoneReceiver } from '../src/main/iphone-receiver.ts'
import { computeObsAuth, setupObsBrowserSource } from '../src/main/obs-client.ts'
import { buildObsClientState, generateObsToken, ObsServer } from '../src/main/obs-server.ts'
import { allows, INVOKE } from '../src/shared/channels.ts'
import { isNeutral } from '../src/shared/motion.ts'
import { encodeQr, qrSvgDataUrl } from '../src/shared/qr.ts'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings.ts'
import type { AppState, IphoneStatus, MotionFrame, ObsStatus } from '../src/shared/types.ts'

const waitFor = async (fn: () => boolean, timeoutMs = 3000) => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timeout')
}

test('iPhone / OBS の設定は安全な範囲に丸められ、権限チェックが機能する', () => {
  const merged = mergeSettings(DEFAULT_SETTINGS, {
    tracking: { source: 'iphone', iphonePort: 99999, iphonePin: '123456' },
    obs: { enabled: true, port: 80, token: '0123456789abcdef01234567', width: 9999, height: 10, hideDesktopOverlay: true, wsPort: 4455 }
  })
  assert.equal(merged.tracking.source, 'iphone')
  assert.equal(merged.tracking.iphonePort, 65535)
  assert.equal(merged.tracking.iphonePin, '123456')
  assert.equal(merged.obs.enabled, true)
  assert.equal(merged.obs.port, 1024)
  assert.equal(merged.obs.width, 3840)
  assert.equal(merged.obs.height, 2160 > 160 ? 160 : merged.obs.height)
  assert.equal(merged.obs.token, '0123456789abcdef01234567')

  const rejected = mergeSettings(merged, {
    tracking: { source: 'unknown', iphonePin: '12ab' },
    obs: { token: 'short' }
  })
  assert.equal(rejected.tracking.source, 'iphone')
  assert.equal(rejected.tracking.iphonePin, '123456')
  assert.equal(rejected.obs.token, '0123456789abcdef01234567')

  for (const ch of ['iphone:regeneratePin', 'obs:regenerateToken', 'obs:copyUrl', 'obs:setup'] as const) {
    assert.equal(allows(INVOKE, ch, 'control'), true, ch)
    for (const role of ['overlay', 'tracker', 'calibration', undefined]) {
      assert.equal(allows(INVOKE, ch, role), false, `${ch}:${role}`)
    }
  }
})

test('オフライン QR コードはペアリング URI をエンコードできる', () => {
  const uri = 'ovrcerlay://pair?h=192.168.1.10&p=39540&c=123456'
  const qr = encodeQr(uri)
  assert.equal(qr.size, 33)
  assert.equal(qr.modules.length, 33 * 33)
  const svgUrl = qrSvgDataUrl(uri)
  assert.ok(svgUrl.startsWith('data:image/svg+xml;charset=utf-8,'))
  assert.throws(() => encodeQr('x'.repeat(200)))
})

test('iPhone UDP レシーバーは自動検出・PIN 認証・順序制御・設定返信・切断検知を行う', async () => {
  const motions: MotionFrame[] = []
  const modeChanges: string[] = []
  let latestStatus: IphoneStatus | null = null
  const pin = generateIphonePin()
  assert.match(pin, /^\d{6}$/)

  const receiver = new IphoneReceiver({
    bindHost: '127.0.0.1',
    staleTimeoutMs: 300,
    onMotion: (f) => motions.push(f),
    onModeChange: (m) => modeChanges.push(m),
    onStatus: (s) => (latestStatus = s)
  })
  const client = createSocket('udp4')
  const replies: Record<string, unknown>[] = []
  client.on('message', (buf) => {
    replies.push(JSON.parse(buf.toString('utf8')) as Record<string, unknown>)
  })

  try {
    receiver.sync({ active: true, port: 0, pin, pose: true, hands: true, fps: 60 })
    await waitFor(() => receiver.listeningPort > 0 && latestStatus?.state === 'waiting')
    const port = receiver.listeningPort

    const send = (obj: unknown) =>
      new Promise<void>((res, rej) =>
        client.send(Buffer.from(JSON.stringify(obj)), port, '127.0.0.1', (e) => (e ? rej(e) : res()))
      )

    // 1. 自動検出: hello を返すが PIN は含めない
    await send({ v: 1, t: 'discover' })
    await waitFor(() => replies.some((r) => r.t === 'hello'))
    const hello = replies.find((r) => r.t === 'hello')!
    assert.equal(hello.port, port)
    assert.equal('pin' in hello, false)

    const sampleFace = { yaw: 0.1, pitch: -0.05, roll: 0.02, position: [1, 2, -40], shapes: { eyeBlink_L: 0.5, eyeLookOut_R: 0.4, jawOpen: 0.2 } }
    const sampleHand = { points: Array.from({ length: 21 }, () => [0, 0, 0]), upper: [0, -1, 0.2], lower: [0, 1, 0.2] }

    // 2. 不正な PIN は無視される
    await send({ v: 1, t: 'm', pin: '000000', seq: 1, device: 'Fake', face: sampleFace })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(motions.length, 0)

    // 3. 正しい PIN で受信し、_L/_R が Left/Right へ正規化され、cfg が返る
    await send({
      v: 1,
      t: 'm',
      pin,
      seq: 10,
      device: 'Test iPhone',
      mode: 'arkit',
      fps: 60,
      ms: 2.5,
      face: sampleFace,
      body: { roll: 0.05, yaw: -0.03 },
      leftHand: sampleHand,
      rightHand: null
    })
    await waitFor(() => motions.length === 1 && latestStatus?.state === 'connected')
    assert.deepEqual(modeChanges, ['arkit'])
    assert.equal(receiver.currentMode, 'arkit')
    assert.equal(motions[0]!.face?.shapes.eyeBlinkLeft, 0.5)
    assert.equal(motions[0]!.face?.shapes.eyeLookOutRight, 0.4)
    assert.equal(motions[0]!.face?.shapes.jawOpen, 0.2)
    assert.equal(latestStatus!.deviceName, 'Test iPhone')
    assert.equal(latestStatus!.faceDetected, true)
    assert.equal(latestStatus!.hasBody, true)
    assert.equal(latestStatus!.hasHands, true)
    await waitFor(() => replies.some((r) => r.t === 'cfg'))
    const cfg = replies.find((r) => r.t === 'cfg')!
    assert.deepEqual({ pose: cfg.pose, hands: cfg.hands, fps: cfg.fps }, { pose: true, hands: true, fps: 60 })

    // 4. 古い seq は破棄される
    await send({ v: 1, t: 'm', pin, seq: 9, device: 'Test iPhone', mode: 'arkit', face: sampleFace })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(motions.length, 1)

    // 5. bye パケットで即座に waiting へ戻る
    await send({ v: 1, t: 'bye', pin })
    await waitFor(() => latestStatus?.state === 'waiting')

    // 6. インカメ (arkit) → 外カメ (vision-back) → 非TrueDepthインカメ (vision-front) で onModeChange が発火し、タイムアウトで waiting へ戻る
    await send({ v: 1, t: 'm', pin, seq: 11, device: 'Test iPhone', mode: 'vision-back', face: sampleFace })
    await waitFor(() => latestStatus?.state === 'connected' && modeChanges.length === 2)
    await send({ v: 1, t: 'm', pin, seq: 12, device: 'Test iPhone', mode: 'vision-front', face: sampleFace })
    await waitFor(() => modeChanges.length === 3)
    assert.deepEqual(modeChanges, ['arkit', 'vision-back', 'vision-front'])
    assert.equal(receiver.currentMode, 'vision-front')
    await waitFor(() => latestStatus?.state === 'waiting', 1500)
  } finally {
    receiver.stop()
    client.close()
  }
})

test('基準姿勢の保存データでは mode を検証する', () => {
  const base = { yaw: 0, pitch: 0, roll: 0, position: [0, 0, -40], shapes: { jawOpen: 0.1 }, bodyRoll: 0, bodyYaw: 0 }
  assert.equal(isNeutral(base), true)
  for (const mode of ['camera', 'arkit', 'vision', 'vision-front', 'vision-back']) {
    assert.equal(isNeutral({ ...base, mode }), true, mode)
  }
  assert.equal(isNeutral({ ...base, mode: 'unknown' }), false)
  assert.equal(isNeutral({ ...base, mode: 123 }), false)
})

test('Webカメラと iPhone の ON/OFF は別に持ち、どちらも初期値は OFF', () => {
  assert.equal(DEFAULT_SETTINGS.tracking.iphoneEnabled, false)
  const iphoneOn = mergeSettings(DEFAULT_SETTINGS, { tracking: { source: 'iphone', iphoneEnabled: true } })
  const switched = mergeSettings(iphoneOn, { tracking: { source: 'camera' } })
  assert.equal(switched.tracking.cameraEnabled, false)
})

test('iPhone UDP レシーバーは違うコードが続くと新しい接続を止め、接続中の iPhone は止めない', async () => {
  const pin = '123456'
  const motions: MotionFrame[] = []
  let status: IphoneStatus | null = null
  const receiver = new IphoneReceiver({
    bindHost: '127.0.0.1',
    staleTimeoutMs: 5000,
    wrongPinWindowMs: 1000,
    onMotion: (f) => motions.push(f),
    onStatus: (s) => (status = s)
  })
  const phone = createSocket('udp4')
  const other = createSocket('udp4')
  let seq = 0
  const send = (from: typeof phone, code: string, t = 'm') =>
    new Promise<void>((res, rej) =>
      from.send(Buffer.from(JSON.stringify({ v: 1, t, pin: code, seq: ++seq })), receiver.listeningPort, '127.0.0.1', (e) => (e ? rej(e) : res()))
    )
  const settle = () => new Promise((r) => setTimeout(r, 60))

  try {
    receiver.sync({ active: true, port: 0, pin, pose: true, hands: true, fps: 60 })
    await waitFor(() => receiver.listeningPort > 0)

    // 再発行前のコードを送り続けているだけなら止めない
    for (let i = 0; i < 50; i++) await send(phone, '000000')
    await send(phone, pin)
    await waitFor(() => motions.length === 1)

    // ほかの機器が総当たりをしても、接続中の iPhone は動き続ける
    for (let i = 1; i <= 20; i++) await send(other, String(i).padStart(6, '0'))
    await settle()
    await send(other, pin)
    await settle()
    assert.equal(motions.length, 1)
    await send(phone, pin)
    await waitFor(() => motions.length === 2)

    // 切断後は理由を表示し、時間が過ぎたら再開する
    await send(phone, pin, 'bye')
    await waitFor(() => status?.state === 'waiting' && status.error !== '')
    await waitFor(() => status?.error === '')
    await send(other, pin)
    await waitFor(() => motions.length === 3)
  } finally {
    receiver.stop()
    phone.close()
    other.close()
  }
})

test('OBS ローカルサーバーは認証・パストラバーサル防止・透過配信・秘密情報除外を守る', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ovrcerlay-obs-test-'))
  const obsDir = join(dir, 'obs')
  const assetsDir = join(dir, 'assets')
  await mkdir(obsDir, { recursive: true })
  await mkdir(assetsDir, { recursive: true })
  await writeFile(join(obsDir, 'index.html'), '<!doctype html><title>OBS</title>')
  await writeFile(join(assetsDir, 'bundle.js'), 'console.log(1)')
  await writeFile(join(dir, 'secret.txt'), 'TOP_SECRET')

  const token = generateObsToken()
  assert.match(token, /^[0-9a-f]{24}$/)

  const fakeState: AppState = {
    settings: mergeSettings(DEFAULT_SETTINGS, {
      vrmPath: '/Users/secret/avatar.vrm',
      tracking: { iphonePin: '654321' },
      obs: { enabled: true, token }
    }),
    runtime: {
      calibrating: false,
      rendering: true,
      expression: 'happy',
      avatar: { loadId: 1, state: 'ready', name: 'Test', version: 'VRM 1.0', error: '', expressions: ['happy'], browSupport: true, prop: '' },
      tracker: { camera: 'off', mic: 'off', cameraKey: '', cameraError: '', micError: '', faceDetected: false, fps: 0, inferenceMs: 0, micLevel: 0 },
      iphone: { state: 'off', error: '', deviceName: '', addresses: ['192.168.1.9'], port: 39540, pin: '654321', faceDetected: false, fps: 0, inferenceMs: 0, hasBody: false, hasHands: false },
      obs: { state: 'off', error: '', url: '', clients: 0 },
      devices: { cameras: [], mics: [] },
      neutral: null,
      neutralState: 'idle',
      failedShortcuts: []
    }
  }

  let status: ObsStatus = { state: 'off', error: '', url: '', clients: 0 }
  const server = new ObsServer({
    rendererRoot: dir,
    getClientState: () => buildObsClientState(fakeState, 3, true),
    readVrm: async () => ({ id: 3, data: new TextEncoder().encode('glTFtest').buffer as ArrayBuffer, error: '' }),
    onStatus: (s) => (status = s)
  })

  try {
    server.sync({ enabled: true, port: 0, token })
    await waitFor(() => status.state === 'running' && server.listeningPort > 0)
    const base = `http://127.0.0.1:${server.listeningPort}`

    // トークン無し・不正トークンは 403
    assert.equal((await fetch(`${base}/obs/`)).status, 403)
    assert.equal((await fetch(`${base}/obs/?token=wrong`)).status, 403)
    assert.equal((await fetch(`${base}/api/vrm`)).status, 403)
    assert.equal((await fetch(`${base}/api/events`)).status, 403)

    // URL として読めないパスにも応答する
    const badStatus = await new Promise<number | undefined>((res, rej) =>
      httpRequest({ host: '127.0.0.1', port: server.listeningPort, path: '//', timeout: 2000 }, (r) => {
        r.resume()
        res(r.statusCode)
      })
        .on('timeout', () => rej(new Error('no response')))
        .on('error', rej)
        .end()
    )
    assert.equal(badStatus, 400)

    // パストラバーサルは 403
    assert.equal((await fetch(`${base}/assets/..%2Fsecret.txt`)).status, 403)

    // 正常ページとアセットと VRM
    const htmlRes = await fetch(`${base}/obs/?token=${token}`)
    assert.equal(htmlRes.status, 200)
    assert.match(htmlRes.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)
    assert.equal(await htmlRes.text(), '<!doctype html><title>OBS</title>')

    const jsRes = await fetch(`${base}/assets/bundle.js`)
    assert.equal(jsRes.status, 200)

    const vrmRes = await fetch(`${base}/api/vrm?token=${token}`)
    assert.equal(vrmRes.status, 200)
    assert.equal(await vrmRes.text(), 'glTFtest')

    // SSE 接続で秘密情報が含まれない状態と motion が届く
    const abort = new AbortController()
    const sseRes = await fetch(`${base}/api/events?token=${token}`, { signal: abort.signal })
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body!.getReader()
    const firstChunk = new TextDecoder().decode((await reader.read()).value)
    assert.match(firstChunk, /event: state/)
    assert.equal(firstChunk.includes('654321'), false, 'iphonePin must never be sent to OBS')
    assert.equal(firstChunk.includes(token), false, 'obs token must never be echoed in state')
    assert.equal(firstChunk.includes('/Users/secret/avatar.vrm'), false, 'vrmPath must never be sent to OBS')
    await waitFor(() => status.clients === 1)

    server.broadcastMotion({ face: null, body: { roll: 0.1, yaw: 0.2 }, leftHand: null, rightHand: null })
    const secondChunk = new TextDecoder().decode((await reader.read()).value)
    assert.match(secondChunk, /event: motion/)
    assert.match(secondChunk, /"roll":0.1/)

    abort.abort()
    await waitFor(() => status.clients === 0)
  } finally {
    server.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

/** テスト用の最小 RFC 6455 モック OBS WebSocket v5 サーバー */
function startMockObsWs(options: { password?: string; existingInput?: boolean; inScene?: boolean; sceneName?: string; addFails?: boolean }) {
  const recorded: { type: string; data: unknown }[] = []
  const salt = 'test-salt'
  const challenge = 'test-challenge'
  const expectedAuth = options.password ? computeObsAuth(options.password, salt, challenge) : ''

  const sendFrame = (socket: Duplex, text: string, opcode = 0x1) => {
    const payload = Buffer.from(text, 'utf8')
    const header =
      payload.length < 126
        ? Buffer.from([0x80 | opcode, payload.length])
        : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
    socket.write(Buffer.concat([header, payload]))
  }

  const sendClose = (socket: Duplex, code: number) => {
    socket.write(Buffer.from([0x88, 2, code >> 8, code & 0xff]))
    socket.end()
  }

  const server: Server = createServer()
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'] ?? ''
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    sendFrame(
      socket,
      JSON.stringify({
        op: 0,
        d: {
          obsWebSocketVersion: '5.5.0',
          rpcVersion: 1,
          ...(options.password ? { authentication: { salt, challenge } } : {})
        }
      })
    )

    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f
        const masked = (buf[1]! & 0x80) !== 0
        let len = buf[1]! & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          offset = 4
        }
        const need = offset + (masked ? 4 : 0) + len
        if (buf.length < need) return
        const mask = masked ? buf.subarray(offset, offset + 4) : null
        const raw = Buffer.from(buf.subarray(offset + (masked ? 4 : 0), need))
        buf = buf.subarray(need)
        if (mask) for (let i = 0; i < raw.length; i++) raw[i]! ^= mask[i & 3]!
        if (opcode === 0x8) return void socket.end()
        if (opcode !== 0x1) continue

        const msg = JSON.parse(raw.toString('utf8')) as { op: number; d: Record<string, unknown> }
        if (msg.op === 1) {
          if (options.password && msg.d.authentication !== expectedAuth) {
            return void sendClose(socket, 4009)
          }
          sendFrame(socket, JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }))
        } else if (msg.op === 6) {
          const type = String(msg.d.requestType)
          const requestId = String(msg.d.requestId)
          recorded.push({ type, data: msg.d.requestData })
          if (type === 'GetCurrentProgramScene') {
            sendFrame(
              socket,
              JSON.stringify({
                op: 7,
                d: { requestType: type, requestId, requestStatus: { result: true, code: 100 }, responseData: { currentProgramSceneName: options.sceneName ?? '配信' } }
              })
            )
          } else if (type === 'GetInputSettings') {
            sendFrame(
              socket,
              JSON.stringify({
                op: 7,
                d: { requestType: type, requestId, requestStatus: { result: Boolean(options.existingInput), code: options.existingInput ? 100 : 600 } }
              })
            )
          } else if (type === 'GetSceneItemId') {
            sendFrame(
              socket,
              JSON.stringify({
                op: 7,
                d: { requestType: type, requestId, requestStatus: { result: Boolean(options.inScene), code: options.inScene ? 100 : 600 } }
              })
            )
          } else {
            const ok = !(type === 'CreateSceneItem' && options.addFails)
            sendFrame(
              socket,
              JSON.stringify({ op: 7, d: { requestType: type, requestId, requestStatus: { result: ok, code: ok ? 100 : 600 }, responseData: {} } })
            )
          }
        }
      }
    })
  })

  return new Promise<{ port: number; recorded: typeof recorded; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        port: addr.port,
        recorded,
        close: () => new Promise((r) => server.close(() => r()))
      })
    })
  })
}

test('OBS WebSocket v5 クライアントは認証・新規追加・既存更新・エラー処理を行える', async () => {
  // 1. パスワード認証 + 新規ブラウザソース追加
  const mock1 = await startMockObsWs({ password: 'secret-pass', existingInput: false, sceneName: 'メイン' })
  try {
    const missingPw = await setupObsBrowserSource({
      wsPort: mock1.port,
      password: '',
      url: 'http://127.0.0.1:39550/obs/?token=abc',
      width: 1280,
      height: 720,
      fps: 60
    })
    assert.equal(missingPw.ok, false)
    assert.match(missingPw.message, /パスワードが設定/)

    const wrongPw = await setupObsBrowserSource({
      wsPort: mock1.port,
      password: 'wrong',
      url: 'http://127.0.0.1:39550/obs/?token=abc',
      width: 1280,
      height: 720,
      fps: 60
    })
    assert.equal(wrongPw.ok, false)
    assert.match(wrongPw.message, /パスワードが違います/)

    const created = await setupObsBrowserSource({
      wsPort: mock1.port,
      password: 'secret-pass',
      url: 'http://127.0.0.1:39550/obs/?token=abc',
      width: 1280,
      height: 720,
      fps: 60
    })
    assert.equal(created.ok, true)
    assert.match(created.message, /メイン/)
    assert.ok(mock1.recorded.some((r) => r.type === 'CreateInput'))
  } finally {
    await mock1.close()
  }

  // 2. 既存ソースがある場合は更新して現在シーンにも配置する
  const mock2 = await startMockObsWs({ existingInput: true, inScene: false, sceneName: '雑談' })
  try {
    const updated = await setupObsBrowserSource({
      wsPort: mock2.port,
      password: '',
      url: 'http://127.0.0.1:39550/obs/?token=xyz',
      width: 800,
      height: 800,
      fps: 30
    })
    assert.equal(updated.ok, true)
    assert.ok(mock2.recorded.some((r) => r.type === 'SetInputSettings'))
    assert.ok(mock2.recorded.some((r) => r.type === 'CreateSceneItem'))
  } finally {
    await mock2.close()
  }

  // 3. シーンに追加できなかったときは成功と伝えない
  const mock3 = await startMockObsWs({ existingInput: true, inScene: false, addFails: true })
  try {
    const failed = await setupObsBrowserSource({
      wsPort: mock3.port,
      password: '',
      url: 'http://127.0.0.1:39550/obs/?token=xyz',
      width: 800,
      height: 800,
      fps: 30
    })
    assert.equal(failed.ok, false)
  } finally {
    await mock3.close()
  }
})
