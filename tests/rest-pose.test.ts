import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Euler, Quaternion, Vector3 } from 'three'
import { applyRestFix, restFixes } from '../src/renderer/overlay/rest-pose.ts'

const near = (a: Vector3, b: Vector3) => assert.ok(a.distanceTo(b) < 1e-6, `${a.toArray()} != ${b.toArray()}`)
const turn = (x: number, y: number, z: number) => new Quaternion().setFromEuler(new Euler(x, y, z, 'YXZ'))

/** 左腕を z 軸まわりに下ろしたモデル。肘と手首も少し曲げておく */
function aPose(down: number, elbow = 0.1, wrist = 0.05) {
  const dir = (a: number) => new Vector3(Math.cos(a), -Math.sin(a), 0)
  const offsets: Record<string, Vector3> = {
    leftLowerArm: dir(down).multiplyScalar(0.25),
    leftHand: dir(down + elbow).multiplyScalar(0.22),
    leftMiddleProximal: dir(down + elbow + wrist).multiplyScalar(0.08),
    rightLowerArm: dir(down).multiplyScalar(0.25).setX(-0.25 * Math.cos(down)),
    rightHand: dir(down).multiplyScalar(0.22).setX(-0.22 * Math.cos(down))
  }
  return { offsets, fixes: restFixes((name) => offsets[name]?.clone() ?? null) }
}

test('T ポーズのモデルは補正しない', () => {
  assert.equal(aPose(0, 0, 0).fixes.size, 0)
})

test('A ポーズでも、T ポーズ基準の回転で同じ向きになる', () => {
  const { offsets, fixes } = aPose(0.6)
  const local = { UpperArm: turn(0.2, 0.3, -1.22), LowerArm: turn(0, -0.5, 0.1), Hand: turn(0.1, 0, -0.08), MiddleProximal: turn(0, 0, -0.4) }
  let tWorld = new Quaternion()
  let aWorld = new Quaternion()
  const children = { UpperArm: 'LowerArm', LowerArm: 'Hand', Hand: 'MiddleProximal', MiddleProximal: null } as const
  for (const [bone, q] of Object.entries(local) as [keyof typeof local, Quaternion][]) {
    tWorld = tWorld.clone().multiply(q)
    aWorld = aWorld.clone().multiply(applyRestFix(q.clone(), fixes.get('left' + bone)))
    const child = children[bone]
    // 子ボーンへの向きが、T ポーズのモデルで同じ回転をしたときと一致する
    if (child) near(offsets['left' + child]!.clone().normalize().applyQuaternion(aWorld), new Vector3(1, 0, 0).applyQuaternion(tWorld))
  }
})

test('右腕は -X を基準にし、指の向きが測れないときは前腕に合わせる', () => {
  const { offsets, fixes } = aPose(0.7)
  const upper = fixes.get('rightUpperArm')!.self
  near(offsets.rightLowerArm!.clone().normalize().applyQuaternion(upper), new Vector3(-1, 0, 0))
  assert.ok(fixes.get('rightHand')!.self.equals(fixes.get('rightLowerArm')!.self))
})
