// アプリアイコン (resources/icon.png, icon.ico) を描く。デザインを変えたときだけ実行する。
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'

const out = join(dirname(fileURLToPath(import.meta.url)), '../resources')
const circle = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) < r
const roundRect = (x, y, x0, y0, x1, y1, r) => {
  const dx = Math.max(x0 + r - x, x - (x1 - r), 0)
  const dy = Math.max(y0 + r - y, y - (y1 - r), 0)
  return x >= x0 && x <= x1 && y >= y0 && y <= y1 && Math.hypot(dx, dy) < r
}

/** 画面の枠と、その手前に重なる人物 (座標は 0-1) */
function color(x, y) {
  if (circle(x, y, 0.5, 0.45, 0.17) || (roundRect(x, y, 0.2, 0.67, 0.8, 1.2, 0.26) && y < 0.95)) return [94, 224, 208]
  if (circle(x, y, 0.5, 0.45, 0.22) || roundRect(x, y, 0.15, 0.62, 0.85, 1.2, 0.3)) {
    return roundRect(x, y, 0.04, 0.1, 0.96, 0.95, 0.16) ? [20, 24, 29] : null
  }
  if (roundRect(x, y, 0.12, 0.18, 0.88, 0.87, 0.09)) return [52, 66, 78]
  return roundRect(x, y, 0.04, 0.1, 0.96, 0.95, 0.16) ? [20, 24, 29] : null
}

function png(size) {
  const S = 4
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0]
      let hit = 0
      for (let i = 0; i < S * S; i++) {
        const c = color((px + ((i % S) + 0.5) / S) / size, (py + (Math.floor(i / S) + 0.5) / S) / size)
        if (c) hit++, c.forEach((v, k) => (sum[k] += v))
      }
      const at = py * (size * 4 + 1) + 1 + px * 4
      if (hit) raw.set([...sum.map((v) => Math.round(v / hit)), Math.round((hit / (S * S)) * 255)], at)
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const buf = Buffer.alloc(body.length + 8)
    buf.writeUInt32BE(data.length, 0)
    body.copy(buf, 4)
    buf.writeUInt32BE(crc32(body), body.length + 4)
    return buf
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(size, 0)
  head.writeUInt32BE(size, 4)
  head.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ])
}

const sizes = [16, 24, 32, 48, 64, 128, 256]
const images = sizes.map(png)
const header = Buffer.alloc(6 + 16 * sizes.length)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(sizes.length, 4)
let offset = header.length
sizes.forEach((size, i) => {
  const at = 6 + i * 16
  header.set([size % 256, size % 256, 0, 0, 1, 0, 32, 0], at)
  header.writeUInt32LE(images[i].length, at + 8)
  header.writeUInt32LE(offset, at + 12)
  offset += images[i].length
})
writeFileSync(join(out, 'icon.ico'), Buffer.concat([header, ...images]))
writeFileSync(join(out, 'icon.png'), images.at(-1))
