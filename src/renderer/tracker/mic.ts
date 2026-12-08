import { clamp, micLevel } from '../../shared/motion.ts'
import type { Settings } from '../../shared/settings.ts'
import type { MicFrame } from '../../shared/types.ts'

/** マイクの音量と音色だけを取り出す。録音も再生もしない */
export class MicTracker {
  settings: Settings['lipsync']
  private readonly output: (frame: MicFrame) => void
  private readonly ended: () => void
  private track: MediaStreamTrack | null = null
  private context: AudioContext | null = null
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(settings: Settings['lipsync'], output: (frame: MicFrame) => void, ended: () => void) {
    this.settings = settings
    this.output = output
    this.ended = ended
  }

  async start(isCurrent: () => boolean) {
    const { micId } = this.settings
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(micId && { deviceId: { exact: micId } }),
        // 通話用の加工を有効にすると、Windows が他アプリの音量を下げることがある
        echoCancellation: false,
        autoGainControl: false,
        noiseSuppression: false
      }
    })
    const track = stream.getAudioTracks()[0]!
    if (!isCurrent()) return track.stop()
    this.track = track
    track.addEventListener('ended', () => {
      if (this.track === track) this.ended()
    })

    const context = (this.context = new AudioContext({ latencyHint: 'interactive' }))
    if (context.state === 'suspended') await context.resume()
    if (!isCurrent() || this.context !== context) return
    const analyser = context.createAnalyser()
    analyser.fftSize = 1024
    analyser.smoothingTimeConstant = 0.3
    context.createMediaStreamSource(stream).connect(analyser)
    const wave = new Float32Array(analyser.fftSize)
    const spectrum = new Uint8Array(analyser.frequencyBinCount)
    const hzPerBin = context.sampleRate / analyser.fftSize

    this.timer = setInterval(() => {
      analyser.getFloatTimeDomainData(wave)
      analyser.getByteFrequencyData(spectrum)
      let power = 0
      for (const v of wave) power += v * v
      const level = micLevel(Math.sqrt(power / wave.length), this.settings.gate, this.settings.gain)
      // 声の帯域 (200-4000Hz) の重心で、こもった母音と明るい母音を大まかに分ける
      let sum = 0
      let weighted = 0
      for (let i = Math.ceil(200 / hzPerBin); i * hzPerBin < 4000; i++) {
        const energy = (spectrum[i]! / 255) ** 2
        sum += energy
        weighted += energy * i * hzPerBin
      }
      const centroid = sum > 0 ? weighted / sum : 0
      this.output({ active: true, level, brightness: clamp((centroid - 500) / 1500) })
    }, 33)
  }

  stop() {
    clearInterval(this.timer)
    this.track?.stop()
    this.track = null
    void this.context?.close()
    this.context = null
    this.output({ active: false, level: 0, brightness: 0 })
  }
}
