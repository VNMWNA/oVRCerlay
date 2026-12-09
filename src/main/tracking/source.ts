import { closeCalibration } from '../calibration.ts'
import { onSettingsChange } from '../settings/patch.ts'
import { discardNeutral } from './neutral.ts'

/** 入力元 (Webカメラ / iPhone) が切り替わったときの後始末 */
export function watchTrackingSource() {
  onSettingsChange((before, { tracking }) => {
    if (before.tracking.source === tracking.source) return
    // Webカメラと iPhone で表情の基準値が大きく異なるため、基準姿勢を取り直す
    discardNeutral()
    // 調整画面は Webカメラ専用
    if (tracking.source === 'iphone') closeCalibration()
  })
}
