import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ObsServer } from '../src/main/obs/server.ts'
import { generateObsToken } from '../src/main/secrets.ts'
import { renderSettingsOf } from '../src/shared/render-settings.ts'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings.ts'
import type { ObsStatus } from '../src/shared/state.ts'

const waitFor = async (fn: () => boolean, timeoutMs = 3000) => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timeout')
}

test('OBS に渡す設定は、描画に使う項目だけ', () => {
  const { tracking, lipsync, ...sections } = renderSettingsOf(DEFAULT_SETTINGS)
  assert.deepEqual(Object.keys(sections).sort(), ['avatar', 'performance', 'sensitivity', 'smoothing', 'view'])
  assert.deepEqual(Object.keys(tracking).sort(), ['linkBlink', 'mirror'])
  assert.deepEqual(Object.keys(lipsync), ['mode'])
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

  const settings = mergeSettings(DEFAULT_SETTINGS, {
    vrmPath: '/Users/secret/avatar.vrm',
    tracking: { iphonePin: '654321', cameraId: 'secret-camera' },
    lipsync: { micId: 'secret-mic' },
    obs: { enabled: true, token }
  })

  let status: ObsStatus = { state: 'off', error: '', url: '', clients: 0 }
  const server = new ObsServer({
    rendererRoot: dir,
    getState: () => ({ visible: true, vrmId: 3, expression: 'happy', neutral: null, settings: renderSettingsOf(settings) }),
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
    for (const secret of ['654321', token, '/Users/secret/avatar.vrm', 'secret-camera', 'secret-mic']) {
      assert.equal(firstChunk.includes(secret), false, `${secret} must never be sent to OBS`)
    }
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
