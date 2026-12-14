import { handsFrom } from '../src/renderer/tracker/body.ts'
import { parseMotion } from '../src/main/validate.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { solveTwoBoneArm } from '../src/renderer/tracker/arm-ik.ts'
import { HandMatcher } from '../src/renderer/tracker/hand-match.ts'
import type { Vec3 } from '../src/shared/motion.ts'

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

test('手の検出なしでも姿勢の手首に追従し、低信頼・画面端や画面外の手首は使わない', () => {
  const points: { x: number; y: number; z: number; visibility: number; presence?: number }[] =
    Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0 }))
  points[11] = { x: 0.65, y: 0.4, z: 0, visibility: 1 }
  points[12] = { x: 0.35, y: 0.4, z: 0, visibility: 1 }
  points[13] = { x: 0.78, y: 0.6, z: 0, visibility: 1 }
  points[15] = { x: 0.85, y: 0.3, z: -0.15, visibility: 1 }
  const empty = { landmarks: [], worldLandmarks: [], handedness: [], handednesses: [] }
  const sample = () => handsFrom(new HandMatcher(), points, points, empty, 1, 0)
  const hands = sample()
  assert.equal(hands.rightHand, null)
  assert.deepEqual(hands.leftHand?.points, [])
  assert.deepEqual(parseMotion({ ...hands })?.leftHand, hands.leftHand)
  points[15].y = 0.8
  assert.ok(sample().leftHand!.lower[1] < hands.leftHand!.lower[1] - 0.5)
  // 画面下端・左右端は机の手首や端の誤推定を避けるため使わない
  points[15].y = 0.95
  assert.equal(sample().leftHand, null)
  points[15].y = 0.5
  points[15].x = 0.02
  assert.equal(sample().leftHand, null)
  points[15].x = 0.85
  // 低信頼 (visibility / presence) は使わない
  points[15].visibility = 0.7
  assert.equal(sample().leftHand, null)
  points[15].visibility = 1
  points[15].presence = 0.5
  assert.equal(sample().leftHand, null)
  points[15].presence = 0.9
  assert.notEqual(sample().leftHand, null)
  points[15].y = 1.1
  assert.equal(sample().leftHand, null)
})

test('手首が肩の正面を1mmまたいでも上腕が跳ねない', () => {
  for (const side of ['left', 'right'] as const) {
    const arm = (x: number) => solveTwoBoneArm({
      side, shoulder: [0, 0, 0], wrist: [x, 0, 0.32], upperLength: 0.3, lowerLength: 0.27
    }).upper
    const a = arm(-0.0005)
    const b = arm(0.0005)
    assert.ok(a.reduce((sum, v, i) => sum + v * b[i]!, 0) > Math.cos(0.5 * Math.PI / 180))
  }
})
