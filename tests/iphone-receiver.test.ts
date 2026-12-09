import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { test } from 'node:test'
import { generateIphonePin } from '../src/main/secrets.ts'
import { IphoneReceiver } from '../src/main/tracking/iphone-receiver.ts'
import type { MotionFrame } from '../src/shared/motion.ts'
import type { IphoneStatus } from '../src/shared/state.ts'

const waitFor = async (fn: () => boolean, timeoutMs = 3000) => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timeout')
}

test('iPhone UDP レシーバーは自動検出・PIN 認証・順序制御・設定返信・切断検知を行う', async () => {
  const motions: MotionFrame[] = []
  const motionModes: (string | undefined)[] = []
  const modeChanges: string[] = []
  let latestStatus: IphoneStatus | null = null
  const pin = generateIphonePin()
  assert.match(pin, /^\d{6}$/)

  const receiver = new IphoneReceiver({
    bindHost: '127.0.0.1',
    staleTimeoutMs: 300,
    onMotion: (f, mode) => {
      motions.push(f)
      motionModes.push(mode)
    },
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
    assert.deepEqual(motionModes, ['arkit'])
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
    assert.equal(motionModes.at(-1), 'vision-front')
    await waitFor(() => latestStatus?.state === 'waiting', 1500)
  } finally {
    receiver.stop()
    client.close()
  }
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
