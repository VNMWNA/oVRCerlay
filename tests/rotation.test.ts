import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { decomposeFaceMatrix } from '../src/shared/rotation.ts'

const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`)

/** R = Ry * Rx * Rz を列優先で作る */
function matrix(yaw: number, pitch: number, roll: number, p = [1, 2, -40]) {
  const [cy, sy, cx, sx, cz, sz] = [yaw, pitch, roll].flatMap((a) => [Math.cos(a), Math.sin(a)]) as number[]
  return [
    cy! * cz! + sy! * sx! * sz!, cx! * sz!, -sy! * cz! + cy! * sx! * sz!, 0,
    -cy! * sz! + sy! * sx! * cz!, cx! * cz!, sy! * sz! + cy! * sx! * cz!, 0,
    sy! * cx!, -sx!, cy! * cx!, 0,
    ...p, 1
  ]
}

test('顔の行列から角度と位置を復元する', () => {
  const r = decomposeFaceMatrix(matrix(0.5, -0.3, 0.2))
  near(r.yaw, 0.5); near(r.pitch, -0.3); near(r.roll, 0.2)
  assert.deepEqual(r.position, [1, 2, -40])
})

test('顔の行列分解は非一様スケールやジンバルロック近傍でも回転を復元する', () => {
  for (const [y, p, r] of [[0.5, -0.3, 0.2], [0.4, Math.PI / 2, 0.3], [-0.7, -Math.PI / 2, 0.2]] as const) {
    const q = new Quaternion().setFromEuler(new Euler(p, y, r, 'YXZ'))
    const m = new Matrix4().compose(new Vector3(5, -3, -45), q, new Vector3(1.03, 0.98, 1.01))
    const d = decomposeFaceMatrix(m.elements)
    const q2 = new Quaternion().setFromEuler(new Euler(d.pitch, d.yaw, d.roll, 'YXZ'))
    assert.ok(q.angleTo(q2) < 1e-5)
    assert.deepEqual(d.position, [5, -3, -45])
  }
})
