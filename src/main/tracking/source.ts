import { trackingSource } from '../../shared/tracking-source.ts'
import { closeCalibration } from '../calibration.ts'
import { onSettingsChange } from '../settings/patch.ts'
import { discardNeutral } from './neutral.ts'

/** 認識に使う機器が切り替わったときの後始末 */
export function watchTrackingSource() {
  onSettingsChange((before, next) => {
    if (before.tracking.source === next.tracking.source) return
    // 機器によって表情の基準値が大きく異なるため、基準姿勢を取り直す
    discardNeutral()
    if (!trackingSource(next).hasCalibration) closeCalibration()
  })
}
