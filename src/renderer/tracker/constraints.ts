import type { Settings } from '../../shared/settings.ts'

/** カメラの開き方。認識と調整画面で同じ映像になるよう、両方で使う */
export function cameraConstraints({ cameraId, resolution, cameraFps }: Settings['tracking']): MediaTrackConstraints {
  const [width, height] = resolution.split('x').map(Number)
  return {
    ...(cameraId && { deviceId: { exact: cameraId } }),
    width: { ideal: width! },
    height: { ideal: height! },
    frameRate: { ideal: cameraFps }
  }
}
