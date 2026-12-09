import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeQr, qrSvgDataUrl } from '../src/renderer/control/qr.ts'

test('オフライン QR コードはペアリング URI をエンコードできる', () => {
  const uri = 'ovrcerlay://pair?h=192.168.1.10&p=39540&c=123456'
  const qr = encodeQr(uri)
  assert.equal(qr.size, 33)
  assert.equal(qr.modules.length, 33 * 33)
  const svgUrl = qrSvgDataUrl(uri)
  assert.ok(svgUrl.startsWith('data:image/svg+xml;charset=utf-8,'))
  assert.throws(() => encodeQr('x'.repeat(200)))
})
