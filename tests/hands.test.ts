import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Quaternion, Vector3 } from 'three'
import { limitWrist, palmRotation, shareTwist, solveArm } from '../src/renderer/overlay/arm.ts'
import { HandFilter, type HandPose } from '../src/renderer/overlay/hand-filter.ts'
import { solveTwoBoneArm } from '../src/shared/arm-ik.ts'
import { HandMatcher } from '../src/shared/hand-match.ts'
import type { HandSample, Vec3 } from '../src/shared/types.ts'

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

test('2 ボーン解析 IK: 届く範囲の手首を厳密に再現し、肘が画面外でも下向き・外側に保たれる', () => {
  for (const side of ['left', 'right'] as const) {
    const s = side === 'left' ? 1 : -1
    const l1 = 0.3
    const l2 = 0.27
    const shoulder: Vec3 = [0.18 * s, 0, 0]
    const wrist: Vec3 = [0.15 * s, 0.05, 0.32]
    const solved = solveTwoBoneArm({ side, shoulder, wrist, upperLength: l1, lowerLength: l2 })
    // 順運動学で手首位置が一致する
    const fk: Vec3 = [
      shoulder[0] + solved.upper[0] * l1 + solved.lower[0] * l2,
      shoulder[1] + solved.upper[1] * l1 + solved.lower[1] * l2,
      shoulder[2] + solved.upper[2] * l1 + solved.lower[2] * l2
    ]
    assert.ok(Math.hypot(fk[0] - wrist[0], fk[1] - wrist[1], fk[2] - wrist[2]) < 1e-5)
    // 肘が肩より下に落ちて外側を向く
    assert.ok(solved.elbow[1] < shoulder[1])
    assert.ok(solved.elbow[0] * s > shoulder[0] * s * 0.5)
    // 届かない遠距離でも NaN にならず単位ベクトルを返す
    const far = solveTwoBoneArm({ side, shoulder, wrist: [0, 5, 5], upperLength: l1, lowerLength: l2 })
    assert.ok([...far.upper, ...far.lower].every(Number.isFinite))
    assert.ok(Math.abs(Math.hypot(...far.upper) - 1) < 1e-6)
    assert.ok(Math.abs(Math.hypot(...far.lower) - 1) < 1e-6)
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

test('手の左右: 誤検出や交差があっても、正しい腕の手を使い続ける', () => {
  const at = (x: number, y: number) => ({ x, y })
  const match = (matcher: HandMatcher, hands: { x: number; y: number }[], left: { x: number; y: number }, right: { x: number; y: number }, now = 0) => {
    const r = matcher.match(hands, { left, right }, 0.5, 4 / 3, now)
    return [r.left, r.right]
  }
  // 同じ手が 2 つ検出されても、反対の手首から遠いほうではなく、自分の手首に近いほうを使う
  assert.deepEqual(match(new HandMatcher(), [at(0.84, 0.48), at(0.84, 0.36)], at(0.84, 0.45), at(0.15, 1.36)), [0, -1])
  // 自分の手首が画面の端で推測でも、近くにある反対の手首には割り当てない
  assert.deepEqual(match(new HandMatcher(), [at(0.4, 0.6)], at(0.62, 0.85), at(0.41, 0.62)), [-1, 0])

  // 交差中に姿勢推定の手首が片側へ寄っても、直前と同じ腕のままにする
  const crossing = new HandMatcher()
  assert.deepEqual(match(crossing, [at(0.36, 0.7), at(0.42, 0.68)], at(0.36, 0.7), at(0.42, 0.68), 0), [0, 1])
  assert.deepEqual(match(crossing, [at(0.32, 0.72), at(0.45, 0.68)], at(0.35, 0.72), at(0.29, 0.67), 66), [0, 1])
  // 覚えている位置は古くなったら使わない
  assert.deepEqual(match(crossing, [at(0.32, 0.72), at(0.45, 0.68)], at(0.35, 0.72), at(0.29, 0.67), 1000), [1, 0])

  // 取り違えても、姿勢推定の手首が正しくなれば戻る
  const swapped = new HandMatcher()
  assert.deepEqual(match(swapped, [at(0.65, 0.6), at(0.42, 0.6)], at(0.42, 0.6), at(0.65, 0.6), 0), [1, 0])
  assert.deepEqual(match(swapped, [at(0.65, 0.6), at(0.42, 0.6)], at(0.65, 0.6), at(0.42, 0.6), 66), [0, 1])

  // 姿勢がなければ、体の中心からの左右で始め、中心を越えても直前と同じ腕を使う
  const alone = new HandMatcher()
  assert.deepEqual(alone.match([at(0.55, 0.5)], null, 0.5, 4 / 3, 0), { left: 0, right: -1 })
  assert.deepEqual(alone.match([at(0.45, 0.5)], null, 0.5, 4 / 3, 66), { left: 0, right: -1 })
  assert.deepEqual(new HandMatcher().match([at(0.45, 0.5)], null, 0.5, 4 / 3, 0), { left: -1, right: 0 })
  assert.deepEqual(alone.match([], null, 0.5, 4 / 3, 99), { left: -1, right: -1 })
})
