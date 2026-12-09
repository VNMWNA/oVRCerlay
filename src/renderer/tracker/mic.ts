import { clamp } from '../../shared/math.ts'
import type { MicFrame } from '../../shared/motion.ts'
import type { Settings } from '../../shared/settings.ts'

/** dBFS を無音しきい値から 0-1 に */
export const micLevel = (rms: number, gate: number, gain: number) =>
  clamp(((20 * Math.log10(Math.max(rms, 1e-6)) - gate) / 35) * gain)

/** マイクの音量と音色だけを取り出す。録音も再生もしない */
export class MicTracker {
  settings: Settings['lipsync']
  private readonly output: (frame: MicFrame) => void
  private readonly ended: () => void
  private stream: MediaStream | null = null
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
    const track = stream.getAudioTracks()[0]
    if (!track || !isCurrent()) {
      stream.getTracks().forEach((t) => t.stop())
      if (!track) throw new Error('音声がありません')
      return
    }
    this.stream = stream
    track.addEventListener('ended', () => {
      if (this.stream === stream) this.ended()
    })

    const context = (this.context = new AudioContext({ latencyHint: 'interactive' }))
    // スリープからの復帰や再生機器の変更で止められたら、再開する
    const resume = () => {
      if (this.context === context && context.state !== 'running') void context.resume().catch(() => {})
    }
    context.addEventListener('statechange', resume)
    resume()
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
      for (let i = Math.ceil(200 / hzPerBin); i < spectrum.length && i * hzPerBin < 4000; i++) {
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
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    const { context } = this
    this.context = null
    void context?.close().catch(() => {})
    this.output({ active: false, level: 0, brightness: 0 })
  }
}
