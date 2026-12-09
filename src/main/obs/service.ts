import { clipboard } from 'electron'
import { isRecord } from '../../shared/guards.ts'
import { renderSettingsOf } from '../../shared/render-settings.ts'
import { isShowable, publish, runtime, store, sync } from '../app-state.ts'
import { currentVrm, readCurrentVrm } from '../avatar/current.ts'
import { setupObsBrowserSource } from './client.ts'
import { ObsServer } from './server.ts'

export const obsServer = new ObsServer({
  getState: () => ({
    visible: isShowable(),
    vrmId: currentVrm.path ? currentVrm.id : 0,
    expression: runtime.expression,
    neutral: store.neutral,
    settings: renderSettingsOf(store.settings)
  }),
  readVrm: async () => (currentVrm.path ? readCurrentVrm() : { id: 0, data: null, error: '' }),
  onStatus: (status) => {
    const { state, clients } = runtime.obs
    runtime.obs = status
    // 見ている画面があるかどうかで、認識を動かすかが変わる
    if (status.state !== state || status.clients !== clients) sync()
    else publish()
  }
})

export function copyObsUrl() {
  if (!runtime.obs.url) return false
  clipboard.writeText(runtime.obs.url)
  return true
}

/** OBS のシーンに、ブラウザソースを追加する */
export function setupObs(request: unknown) {
  const password = isRecord(request) && typeof request.password === 'string' ? request.password.slice(0, 512) : ''
  const { obs, performance } = store.settings
  return setupObsBrowserSource({
    wsPort: obs.wsPort,
    password,
    url: runtime.obs.url,
    width: obs.width,
    height: obs.height,
    fps: performance.fps
  })
}
