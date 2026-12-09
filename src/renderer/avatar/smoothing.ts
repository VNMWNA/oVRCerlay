import { clamp } from '../../shared/math.ts'

/** 低速時は手ブレを抑え、速い動きには追従する One Euro フィルタ */
export class OneEuro {
  private value: number | null = null
  private speed = 0

  filter(x: number, dt: number, minCutoff: number, beta: number): number {
    // 一度でも NaN を取り込むと、以後ずっと戻らなくなる
    if (!Number.isFinite(x)) return this.value ?? 0
    if (this.value === null || dt <= 0) return (this.value ??= x)
    const alpha = (cutoff: number) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt))
    this.speed += alpha(1) * ((x - this.value) / dt - this.speed)
    this.value += alpha(minCutoff + beta * Math.abs(this.speed)) * (x - this.value)
    return this.value
  }

  reset() {
    this.value = null
    this.speed = 0
  }
}

/** スムージング 0-1 → One Euro の最小カットオフ周波数 (Hz) */
export const cutoffFor = (smoothing: number) => 12 * Math.pow(0.04, clamp(smoothing))

/** 時定数 tau (秒) で目標へ近づくとき、dt 秒の間に進む割合 */
export const approach = (dt: number, tau: number) => 1 - Math.exp(-dt / tau)
