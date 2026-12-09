import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

export const generateIphonePin = () => randomInt(0, 1_000_000).toString().padStart(6, '0')
export const generateObsToken = () => randomBytes(12).toString('hex')

/** かかる時間から中身を推測されないように比べる */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}
