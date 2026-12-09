import { publish, runtime, store, sync } from '../app-state.ts'
import { IphoneReceiver } from './iphone-receiver.ts'
import { onMotion } from './motion.ts'
import { cancelNeutral, discardNeutral } from './neutral.ts'

export const iphoneReceiver = new IphoneReceiver({
  onMotion,
  onModeChange: (mode) => {
    // 起動中に切り替えた場合だけでなく、終了中にカメラが変わっていた場合も基準姿勢を取り直す
    if (store.neutral?.mode === mode) return
    discardNeutral()
    sync()
  },
  onStatus: (status) => {
    const disconnected = runtime.iphone.state === 'connected' && status.state !== 'connected'
    runtime.iphone = status
    if (disconnected && store.settings.tracking.source === 'iphone') cancelNeutral()
    publish()
  }
})
