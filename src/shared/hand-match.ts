// 検出した手が、左右どちらの腕のものかを決める。DOM/Three.js に依存しない純粋な計算。
// iOS の VisionPoseEstimator.swift にも同じ考え方の実装がある。
import type { ArmSide } from './arm-ik.ts'

interface Point {
  x: number
  y: number
}

/** 手と手首がこれより離れていたら、その腕の手とはみなさない (画面の高さを 1 とした距離) */
const MAX_GAP = 0.42
/** 直前の位置との近さを、姿勢推定の手首との近さに比べてどれだけ重く見るか。1 以上にすると、一度取り違えたときに戻れなくなる */
const STICKINESS = 0.6
/** 見失った手の位置を覚えておく時間 (ms) */
const MEMORY = 400

const SIDES: readonly ArmSide[] = ['left', 'right']

export class HandMatcher {
  private readonly last: Record<ArmSide, (Point & { at: number }) | null> = { left: null, right: null }

  /**
   * @param hands 検出した手の手首 (0-1 の画像座標)
   * @param wrists 姿勢推定の手首。見えにくいときの推定位置も手がかりになるので、そのまま渡す。姿勢がなければ null
   * @param centerX 体の中心。手首と比べられないとき、ここより右に写る手を本人の左手とみなす (鏡像でない画像)
   * @returns それぞれの腕に使う手の番号。なければ -1
   */
  match(hands: Point[], wrists: Record<ArmSide, Point> | null, centerX: number, aspect: number, now: number): Record<ArmSide, number> {
    const gap = (a: Point, b: Point) => Math.hypot((a.x - b.x) * aspect, a.y - b.y)
    // 遠さを頭打ちにする。反対の手首から遠いというだけで、誤検出した手が選ばれないようにするため
    const fromLast = SIDES.map((side) => {
      const last = this.last[side]
      return hands.map((hand) => (last && now - last.at <= MEMORY ? Math.min(MAX_GAP, gap(hand, last)) : null))
    })
    const costs = SIDES.map((side, s) =>
      hands.map((hand, i) => {
        const sticky = STICKINESS * (fromLast[s]![i] ?? MAX_GAP / 2)
        const near = wrists ? SIDES.map((w) => gap(hand, wrists[w])) : [Infinity, Infinity]
        if (near[s]! < MAX_GAP) return near[s]! + sticky
        if (Math.min(...near) < MAX_GAP) return Infinity
        // どちらの手首とも比べられない手は、直前に近かったほう、それもなければ体の中心からの左右で決める
        const [left, right] = [fromLast[0]![i] ?? MAX_GAP, fromLast[1]![i] ?? MAX_GAP]
        const guess = left === right ? (hand.x >= centerX ? 'left' : 'right') : left < right ? 'left' : 'right'
        return guess === side ? MAX_GAP / 2 + sticky : Infinity
      })
    )

    // 手を使わない組み合わせも含めて、合計が最も小さいものを選ぶ
    const unused = MAX_GAP * (1 + STICKINESS)
    let best = Infinity
    const result: Record<ArmSide, number> = { left: -1, right: -1 }
    for (let l = -1; l < hands.length; l++) {
      for (let r = -1; r < hands.length; r++) {
        if (l >= 0 && l === r) continue
        const total = (costs[0]![l] ?? unused) + (costs[1]![r] ?? unused)
        if (total >= best) continue
        best = total
        result.left = l
        result.right = r
      }
    }
    for (const side of SIDES) {
      const hand = hands[result[side]]
      if (hand) this.last[side] = { x: hand.x, y: hand.y, at: now }
    }
    return result
  }
}
