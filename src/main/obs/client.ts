import { createHash, randomUUID } from 'node:crypto'
import type { ObsSetupResult } from '../../shared/channels.ts'

const INPUT_NAME = 'oVRCerlay'
const DEFAULT_TIMEOUT_MS = 5000

/** OBS WebSocket v5 認証レスポンス文字列を計算する */
export function computeObsAuth(password: string, salt: string, challenge: string): string {
  const secret = createHash('sha256').update(password + salt, 'utf8').digest('base64')
  return createHash('sha256').update(secret + challenge, 'utf8').digest('base64')
}

export interface ObsBrowserSourceParams {
  wsPort: number
  password: string
  url: string
  width: number
  height: number
  fps: number
  timeoutMs?: number
}

interface WsPacket {
  op?: number
  d?: Record<string, unknown>
}

/**
 * ローカルの OBS WebSocket v5 (ws://127.0.0.1:<wsPort>) に接続し、
 * 現在のプログラムシーンへ透過ブラウザソース「oVRCerlay」を自動追加または更新する。
 */
export async function setupObsBrowserSource(params: ObsBrowserSourceParams): Promise<ObsSetupResult> {
  const { wsPort, password, url, width, height, fps, timeoutMs = DEFAULT_TIMEOUT_MS } = params
  if (!Number.isInteger(wsPort) || wsPort < 1024 || wsPort > 65535) {
    return { ok: false, message: 'OBS WebSocket のポート番号が不正です（1024〜65535）' }
  }
  if (!url) {
    return { ok: false, message: '先に「OBS 用ローカルサーバーを有効にする」を ON にしてください' }
  }

  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`)
  const pending = new Map<
    string,
    { resolve: (data: Record<string, unknown>) => void; reject: (error: Error) => void }
  >()
  let settled = false

  const closeSafely = () => {
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close()
    } catch {}
  }

  return new Promise<ObsSetupResult>((resolve) => {
    const finish = (result: ObsSetupResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const p of pending.values()) p.reject(new Error('closed'))
      pending.clear()
      closeSafely()
      resolve(result)
    }

    const timer = setTimeout(() => {
      finish({
        ok: false,
        message: `OBS WebSocket (127.0.0.1:${wsPort}) から応答がありません。OBS が起動しているか確認してください`
      })
    }, timeoutMs)

    const send = (packet: Record<string, unknown>) => {
      ws.send(JSON.stringify(packet))
    }

    const request = (requestType: string, requestData?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((reqResolve, reqReject) => {
        const requestId = randomUUID()
        pending.set(requestId, { resolve: reqResolve, reject: reqReject })
        send({ op: 6, d: { requestType, requestId, ...(requestData ? { requestData } : {}) } })
      })

    ws.addEventListener('error', () => {
      finish({
        ok: false,
        message: `OBS に接続できません（127.0.0.1:${wsPort}）。OBS の「ツール > WebSocket サーバー設定」でサーバーを有効にしてください`
      })
    })

    ws.addEventListener('close', (event) => {
      if (settled) return
      if (event.code === 4009) {
        finish({ ok: false, message: 'OBS WebSocket のパスワードが違います' })
      } else {
        finish({
          ok: false,
          message: `OBS との接続が閉じられました（code ${event.code}）`
        })
      }
    })

    ws.addEventListener('message', (event) => {
      let packet: WsPacket
      try {
        packet = JSON.parse(String(event.data)) as WsPacket
      } catch {
        return
      }
      const d = packet.d ?? {}

      // Hello (op: 0)
      if (packet.op === 0) {
        const authInfo = d.authentication as { challenge?: string; salt?: string } | undefined
        if (authInfo?.challenge && authInfo.salt) {
          if (!password) {
            finish({ ok: false, message: 'OBS WebSocket のパスワードが設定されています。パスワードを入力して再実行してください' })
            return
          }
          send({
            op: 1,
            d: {
              rpcVersion: 1,
              authentication: computeObsAuth(password, authInfo.salt, authInfo.challenge),
              eventSubscriptions: 0
            }
          })
        } else {
          send({ op: 1, d: { rpcVersion: 1, eventSubscriptions: 0 } })
        }
        return
      }

      // Identified (op: 2)
      if (packet.op === 2) {
        void (async () => {
          try {
            const sceneRes = await request('GetCurrentProgramScene')
            const sceneData = (sceneRes.responseData as Record<string, unknown> | undefined) ?? {}
            const sceneName = String(sceneData.currentProgramSceneName ?? sceneData.sceneName ?? '')
            if (!sceneName) {
              finish({ ok: false, message: 'OBS の現在のシーン名を取得できませんでした' })
              return
            }

            const inputSettings = {
              url,
              width,
              height,
              fps,
              fps_custom: true,
              reroute_audio: false,
              shutdown: false,
              restart_when_active: false
            }

            const existing = await request('GetInputSettings', { inputName: INPUT_NAME })
            const existingStatus = existing.requestStatus as { result?: boolean } | undefined
            if (existingStatus?.result) {
              const updated = await request('SetInputSettings', {
                inputName: INPUT_NAME,
                inputSettings,
                overlay: true
              })
              const updatedStatus = updated.requestStatus as { result?: boolean; comment?: string } | undefined
              if (!updatedStatus?.result) {
                finish({
                  ok: false,
                  message: `OBS ソースの更新に失敗しました: ${updatedStatus?.comment ?? '不明なエラー'}`
                })
                return
              }
              // 現在のシーンに未配置なら追加しておく
              const inScene = await request('GetSceneItemId', { sceneName, sourceName: INPUT_NAME })
              const inSceneStatus = inScene.requestStatus as { result?: boolean } | undefined
              if (!inSceneStatus?.result) {
                const added = await request('CreateSceneItem', { sceneName, sourceName: INPUT_NAME, sceneItemEnabled: true })
                const addedStatus = added.requestStatus as { result?: boolean; comment?: string } | undefined
                if (!addedStatus?.result) {
                  finish({
                    ok: false,
                    message: `シーン「${sceneName}」への追加に失敗しました: ${addedStatus?.comment ?? '不明なエラー'}`
                  })
                  return
                }
                finish({
                  ok: true,
                  message: `「${INPUT_NAME}」ソースを更新し、シーン「${sceneName}」に追加しました`
                })
                return
              }
              finish({
                ok: true,
                message: `シーン「${sceneName}」の「${INPUT_NAME}」ブラウザソースを更新しました`
              })
              return
            }

            const created = await request('CreateInput', {
              sceneName,
              inputName: INPUT_NAME,
              inputKind: 'browser_source',
              inputSettings,
              sceneItemEnabled: true
            })
            const createdStatus = created.requestStatus as { result?: boolean; comment?: string } | undefined
            if (!createdStatus?.result) {
              finish({
                ok: false,
                message: `OBS ソースの作成に失敗しました: ${createdStatus?.comment ?? '不明なエラー'}`
              })
              return
            }
            finish({
              ok: true,
              message: `シーン「${sceneName}」に「${INPUT_NAME}」透過ブラウザソースを追加しました`
            })
          } catch (error) {
            finish({
              ok: false,
              message: `OBS への設定中にエラーが発生しました: ${error instanceof Error ? error.message : String(error)}`
            })
          }
        })()
        return
      }

      // RequestResponse (op: 7)
      if (packet.op === 7 && typeof d.requestId === 'string') {
        const entry = pending.get(d.requestId)
        if (entry) {
          pending.delete(d.requestId)
          entry.resolve(d)
        }
      }
    })
  })
}
