import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Quaternion, Vector3 } from 'three'
import { limitWrist, palmRotation, shareTwist, solveArm } from '../src/renderer/avatar/arm-rotation.ts'
import { HandFilter, type HandPose } from '../src/renderer/avatar/hand-filter.ts'
import type { HandSample, Vec3 } from '../src/shared/motion.ts'

/** 指先を上に向けた左手。turn = 0 で手のひらが手前、π で手の甲が手前 */
function hand(turn = 0, noise = () => 0): HandSample {
  const at = (x: number, y: number): Vec3 => [-x * Math.cos(turn) + noise(), y + noise(), x * Math.sin(turn) + noise()]
  const fingers = [0.03, 0.01, -0.01, -0.03].flatMap((x) => [0.09, 0.13, 0.155, 0.175].map((y) => at(x, y)))
  return {
    points: [at(0, 0), at(0.03, 0.03), at(0.05, 0.06), at(0.06, 0.09), at(0.065, 0.11), ...fingers],
    upper: [0.1 + noise(), -0.25 + noise(), 0.05 + noise()],
    lower: [0.02 + noise(), 0.2 + noise(), 0.15 + noise()]
  }
}

/** 30fps で認識し、60fps で描く */
function play(filter: HandFilter, from: number, to: number, sample: (t: number) => HandSample | null) {
  const poses: (HandPose | null)[] = []
  for (let i = Math.round(from * 60); i < Math.round(to * 60); i++) {
    const now = (i * 1000) / 60
    if (i % 2 === 0) filter.onSample(sample(i / 60), 0.6, now)
    const pose = filter.step(1 / 60, now)
    poses.push(pose && { ...pose, palm: pose.palm.clone() })
  }
  return poses
}

const turns = (poses: (HandPose | null)[]) => poses.slice(1).map((p, i) => p!.palm.angleTo(poses[i]!.palm))

test('手: 認識のブレを抑える', () => {
  let seed = 1
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.01
  const raw = Array.from({ length: 30 }, () => hand(0, noise)).map((h) => palmRotation('left', new Vector3(...h.points[9]!).sub(new Vector3(...h.points[0]!)), new Vector3(...h.points[5]!).sub(new Vector3(...h.points[17]!)))!)
  const shake = Math.max(...raw.slice(1).map((q, i) => q.angleTo(raw[i]!)))
  const filter = new HandFilter('left')
  play(filter, 0, 1, () => hand(0, noise))
  const smooth = Math.max(...turns(play(filter, 1, 3, () => hand(0, noise))))
  assert.ok(smooth < shake / 5, `${shake} -> ${smooth}`)
})

test('手: 短い途切れでは腕を下ろさず、見えなくなったら下ろす', () => {
  const filter = new HandFilter('left')
  assert.equal(play(filter, 0, 1, () => hand()).at(-1)!.weight, 1)
  assert.ok(play(filter, 1, 1.3, () => null).every((p) => p!.weight === 1))
  assert.ok(play(filter, 1.3, 2, () => hand()).every((p) => p!.weight === 1))
  assert.equal(play(filter, 2, 3.2, () => null).at(-1), null)
})

test('手: 一瞬だけの誤認識では腕を上げない', () => {
  assert.ok(play(new HandFilter('left'), 0, 1, (t) => (t < 0.05 ? hand() : null)).every((p) => p === null))
})

test('手: 裏表の一瞬の誤認識は無視し、本当に返した手には飛ばずに付いていく', () => {
  const filter = new HandFilter('left')
  play(filter, 0, 1, () => hand())
  assert.ok(Math.max(...turns(play(filter, 1, 2, (t) => hand(t > 1.2 && t < 1.3 ? Math.PI * 0.9 : 0)))) < 0.001)
  const turned = play(filter, 2, 3.5, () => hand(Math.PI * 0.9))
  assert.ok(Math.max(...turns(turned)) < 0.21)
  assert.ok(Math.abs(turned[0]!.palm.angleTo(turned.at(-1)!.palm) - Math.PI * 0.9) < 0.05)
})

test('手: 点がすべて重なっていても壊れない', () => {
  const broken: HandSample = { points: Array.from({ length: 21 }, (): Vec3 => [0, 0, 0]), upper: [0, 0, 0], lower: [0, 0, 0] }
  const pose = play(new HandFilter('right'), 0, 1, () => broken).at(-1)!
  assert.ok([...pose.upper, ...pose.lower, ...pose.palm.toArray(), ...pose.curls, pose.thumb].every(Number.isFinite))
})

test('腕: ひねりを前腕に分けても手の向きは変わらず、裏返しをまたいでも飛ばない', () => {
  for (const side of ['left', 'right'] as const) {
    let twist = 0
    let most = 0
    let last: Quaternion[] | null = null
    for (let angle = 0; angle <= Math.PI; angle += 0.05) {
      const s = side === 'left' ? -1 : 1
      const palm = palmRotation(side, new Vector3(0, 1, 0.1), new Vector3(s * Math.cos(angle), 0, Math.sin(angle)))!
      const arm = solveArm(side, new Quaternion(), new Vector3(-s * 0.3, -1, 0.2), new Vector3(0, 1, 0.5), palm)
      twist = shareTwist(arm, twist)
      most = Math.max(most, Math.abs(twist))
      const total = arm.upper.clone().multiply(arm.lower).multiply(arm.wrist)
      assert.ok(total.angleTo(palm) < 1e-5)
      limitWrist(arm)
      const now = [arm.lower, arm.wrist]
      if (last) now.forEach((q, i) => assert.ok(q.angleTo(last![i]!) < 0.12, `${side} ${angle.toFixed(2)} ${q.angleTo(last![i]!)}`))
      last = now.map((q) => q.clone())
    }
    assert.ok(most > Math.PI)
  }
})

test('腕: 肘は解剖学的な Y 軸ヒンジのみで曲がり、入力ベクトルを破壊しない', () => {
  for (const side of ['left', 'right'] as const) {
    const s = side === 'left' ? 1 : -1
    const upperIn = new Vector3(0, 0, 2)
    const lowerIn = new Vector3(0, 2, 0)
    const parent = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.25 * s)
    const palm = palmRotation(side, new Vector3(0, 1, 0), new Vector3(-s, 0, 0))!
    const arm = solveArm(side, parent, upperIn, lowerIn, palm)
    // 呼び出し元のベクトルを書き換えない
    assert.deepEqual(upperIn.toArray(), [0, 0, 2])
    assert.deepEqual(lowerIn.toArray(), [0, 2, 0])
    // 肘の回転は Y 軸のみ (横折れ Z / ひねり X はゼロ)
    assert.ok(Math.abs(arm.lower.x) < 1e-6 && Math.abs(arm.lower.z) < 1e-6, `${side}: ${arm.lower.toArray()}`)
    // 最終的な手のひらの向きは完全一致
    const total = parent.clone().multiply(arm.upper).multiply(arm.lower).multiply(arm.wrist)
    assert.ok(total.angleTo(palm) < 1e-5)
  }
})

test('手: 指が甲側へ反っていても内曲げとして誤認しない', () => {
  // 左手で指先が上 (+Y)、手のひらが手前 (+Z)、指の付け根から甲側 (-Z) へ約 25° 反っている
  const hyperextended: HandSample = {
    points: [
      [0, 0, 0],
      [-0.03, 0.03, 0], [-0.05, 0.06, 0], [-0.06, 0.09, 0], [-0.065, 0.11, 0],
      ...[0.03, 0.01, -0.01, -0.03].flatMap((x): Vec3[] => [
        [-x, 0.09, 0],
        [-x, 0.13, -0.018],
        [-x, 0.155, -0.028],
        [-x, 0.175, -0.036]
      ])
    ],
    upper: [0.1, -0.25, 0.05],
    lower: [0.02, 0.2, 0.15]
  }
  const pose = play(new HandFilter('left'), 0, 1, () => hyperextended).at(-1)!
  // 全 4 指の付け根 (MCP) がほぼ 0 に保たれる
  for (const idx of [0, 3, 6, 9]) assert.ok(pose.curls[idx]! < 0.05, `mcp[${idx}]=${pose.curls[idx]}`)
})

test('指が隠れても腕は動き続け、手の回転だけが緩やかに解除・復帰する', () => {
  const filter = new HandFilter('left')
  play(filter, 0, 1, () => hand())
  const hidden = play(filter, 1, 2, () => ({ points: [], upper: [1, 0, 0], lower: [0, 0, 1] }))
  assert.ok(hidden.every((p) => p?.weight === 1))
  assert.ok(hidden[5]!.palmWeight > 0.95)
  const end = hidden.at(-1)!
  assert.ok(end.palmWeight < 0.01 && end.upper[0] > 0.98 && end.lower[2] > 0.98)
  const back = play(filter, 2, 3, () => hand())
  assert.ok(back[0]!.palmWeight < 0.3 && back.at(-1)!.palmWeight > 0.99)
})

test('手: 認識が5fps程度まで落ちても手のひらの重みが下がらず振動しない', () => {
  const filter = new HandFilter('left')
  const palmWeights: number[] = []
  for (let i = 0; i < 180; i++) {
    const now = (i * 1000) / 60
    // 5fps (200ms 間隔) でサンプルを供給
    if (i % 12 === 0) filter.onSample(hand(), 0.6, now)
    const pose = filter.step(1 / 60, now)
    if (i >= 60) palmWeights.push(pose!.palmWeight)
  }
  assert.ok(Math.min(...palmWeights) > 0.99, `min palmWeight=${Math.min(...palmWeights)}`)
})

test('腕は静止時の微振動を抑え、大きな動きにはすぐ追従する', () => {
  const filter = new HandFilter('left')
  const stationary: number[] = []
  for (let i = 0; i < 122; i++) {
    const now = i * 1000 / 30
    // 15fpsの姿勢推定を30fpsで受信
    const noise = Math.floor(i / 2) % 2 ? 0.02 : -0.02
    const upper: Vec3 = i < 120 ? [noise, -1, 0] : [1, 0, 0]
    filter.onSample({ points: [], upper, lower: [0, 0, 1] }, 0.6, now)
    const pose = filter.step(1 / 30, now)
    if (i >= 60 && i < 120) stationary.push(pose!.upper[0])
    if (i === 121) assert.ok(pose!.upper[0] > 0.75)
  }
  assert.ok(Math.max(...stationary) - Math.min(...stationary) < 0.006)
})
