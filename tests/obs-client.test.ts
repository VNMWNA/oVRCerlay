import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { test } from 'node:test'
import { computeObsAuth, setupObsBrowserSource } from '../src/main/obs/client.ts'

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
