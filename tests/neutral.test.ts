import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Euler, Quaternion, Vector3 } from 'three'
import type { MotionFrame } from '../src/shared/motion.ts'
import { applyNeutral, averageNeutral, isNeutral } from '../src/shared/neutral.ts'

const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`)

const frame = (yaw: number, blinkLeft: number): MotionFrame => ({
  face: { yaw, pitch: 0.1, roll: 0.2, position: [3, 4, -40], shapes: { eyeBlinkLeft: blinkLeft, eyeBlinkRight: 0, jawOpen: 0.1 } },
  body: { roll: 0.1, yaw: 0.2 },
  leftHand: { points: [[1, 2, 3]], upper: [1, 0, 0], lower: [0, 1, 0] },
  rightHand: null
})

test('基準姿勢は平均、まばたきの混入は無視、顔が足りなければ null', () => {
  const n = averageNeutral([0.1, 0.1, 0.1, 0.2, 0.2, 0.2].map((y, i) => frame(y, i === 2 ? 1 : 0.1)))!
  near(n.yaw, 0.15)
  near(n.shapes.eyeBlinkLeft!, 0.1)
  assert.equal(averageNeutral([frame(0, 0)]), null)
  assert.ok(isNeutral(JSON.parse(JSON.stringify(n))))
  assert.equal(isNeutral({ yaw: 1 }), false)
  for (const shapes of [[0.5], { jawOpen: -100 }, { jawOpen: 2 }, null]) assert.equal(isNeutral({ ...n, shapes }), false)
  near(applyNeutral(frame(0, 0), { ...n, shapes: { jawOpen: -100 } }).face!.shapes.jawOpen!, 0.1)
  const d = applyNeutral(frame(0.15, 0.1), n)
  near(d.face!.yaw, 0)
  near(d.face!.position[2], 0)
  near(d.body!.yaw, 0)
  near(d.face!.shapes.eyeBlinkLeft!, 0)
})

test('基準姿勢の保存データでは mode を検証する', () => {
  const base = { yaw: 0, pitch: 0, roll: 0, position: [0, 0, -40], shapes: { jawOpen: 0.1 }, bodyRoll: 0, bodyYaw: 0 }
  assert.equal(isNeutral(base), true)
  for (const mode of ['camera', 'arkit', 'vision', 'vision-front', 'vision-back']) {
    assert.equal(isNeutral({ ...base, mode }), true, mode)
  }
  assert.equal(isNeutral({ ...base, mode: 'unknown' }), false)
  assert.equal(isNeutral({ ...base, mode: 123 }), false)
})

test('カメラが傾いて設置されていても、基準姿勢の相対 3D 変換で他軸への漏れが出ない', () => {
  const qCam = new Quaternion().setFromEuler(new Euler(-0.52, 0.35, 0.17, 'YXZ'))
  const neutralEuler = new Euler().setFromQuaternion(qCam, 'YXZ')
  const p0 = new Vector3(2, -5, -40)
  const neutral = {
    yaw: neutralEuler.y,
    pitch: neutralEuler.x,
    roll: neutralEuler.z,
    position: [p0.x, p0.y, p0.z] as [number, number, number],
    shapes: {},
    bodyRoll: 0,
    bodyYaw: 0
  }
  const qPureYaw = new Quaternion().setFromEuler(new Euler(0, 0.45, 0, 'YXZ'))
  const totalEuler = new Euler().setFromQuaternion(qCam.clone().multiply(qPureYaw), 'YXZ')
  const pForward = p0.clone().add(new Vector3(0, 0, 10).applyQuaternion(qCam))
  const rel = applyNeutral(
    {
      face: { yaw: totalEuler.y, pitch: totalEuler.x, roll: totalEuler.z, position: [pForward.x, pForward.y, pForward.z], shapes: {} },
      body: null,
      leftHand: null,
      rightHand: null
    },
    neutral
  )
  near(rel.face!.yaw, 0.45)
  near(rel.face!.pitch, 0)
  near(rel.face!.roll, 0)
  near(rel.face!.position[0], 0)
  near(rel.face!.position[1], 0)
  near(rel.face!.position[2], 10)
})
