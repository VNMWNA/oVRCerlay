// 外部ライブラリなしでペアリング用 QR コード (ISO/IEC 18004, Byte モード, 誤り訂正 M, Version 1〜6) を生成する。

interface VersionSpec {
  version: number
  size: number
  dataCodewords: number
  ecPerBlock: number
  blocks: number
  alignment: readonly number[]
}

const VERSIONS: readonly VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 16, ecPerBlock: 10, blocks: 1, alignment: [] },
  { version: 2, size: 25, dataCodewords: 28, ecPerBlock: 16, blocks: 1, alignment: [6, 18] },
  { version: 3, size: 29, dataCodewords: 44, ecPerBlock: 26, blocks: 1, alignment: [6, 22] },
  { version: 4, size: 33, dataCodewords: 64, ecPerBlock: 18, blocks: 2, alignment: [6, 26] },
  { version: 5, size: 37, dataCodewords: 86, ecPerBlock: 24, blocks: 2, alignment: [6, 30] },
  { version: 6, size: 41, dataCodewords: 108, ecPerBlock: 16, blocks: 4, alignment: [6, 34] }
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
for (let i = 0, v = 1; i < 255; i++) {
  GF_EXP[i] = v
  GF_EXP[i + 255] = v
  GF_LOG[v] = i
  v = v & 0x80 ? (v << 1) ^ 0x11d : v << 1
}

const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!)

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]!
    for (let j = 0; j < poly.length; j++) {
      next[j]! ^= poly[j]!
      next[j + 1]! ^= gfMul(poly[j]!, root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount)
  const rem = new Uint8Array(ecCount)
  for (const byte of data) {
    const factor = byte ^ rem[0]!
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    if (factor === 0) continue
    for (let i = 0; i < ecCount; i++) rem[i]! ^= gfMul(gen[i + 1]!, factor)
  }
  return rem
}

/** フォーマット情報 15bit (誤り訂正レベル M = 00, マスク 0..7) */
function formatBits(mask: number): number {
  const data = mask & 7 // M = 0b00
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function encodeData(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = []
  const push = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1)
  }
  // Byte mode (0100) + 8-bit length (Versions 1..9)
  push(0b0100, 4)
  push(bytes.length, 8)
  for (const b of bytes) push(b, 8)

  const capBits = spec.dataCodewords * 8
  push(0, Math.min(4, capBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  const pad = [0xec, 0x11]
  for (let i = 0; bits.length < capBits; i++) push(pad[i & 1]!, 8)

  const raw = new Uint8Array(spec.dataCodewords)
  for (let i = 0; i < raw.length; i++) {
    let byte = 0
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b]!
    raw[i] = byte
  }

  const perBlock = spec.dataCodewords / spec.blocks
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  for (let b = 0; b < spec.blocks; b++) {
    const slice = raw.subarray(b * perBlock, (b + 1) * perBlock)
    dataBlocks.push(slice)
    ecBlocks.push(rsRemainder(slice, spec.ecPerBlock))
  }

  const out = new Uint8Array(spec.dataCodewords + spec.blocks * spec.ecPerBlock)
  let pos = 0
  for (let i = 0; i < perBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) out[pos++] = dataBlocks[b]![i]!
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) out[pos++] = ecBlocks[b]![i]!
  }
  return out
}

function buildMatrix(codewords: Uint8Array, spec: VersionSpec): { size: number; modules: Uint8Array } {
  const n = spec.size
  const func = new Uint8Array(n * n)
  const base = new Uint8Array(n * n)
  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return
    func[r * n + c] = 1
    base[r * n + c] = dark ? 1 : 0
  }

  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
        setFunc(r0 + dr, c0 + dc, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, n - 7)
  drawFinder(n - 7, 0)

  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  for (const r of spec.alignment) {
    for (const c of spec.alignment) {
      if (func[r * n + c]) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  // Reserve format areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false)
      setFunc(i, 8, false)
    }
  }
  for (let i = n - 8; i < n; i++) {
    setFunc(8, i, false)
    setFunc(i, 8, false)
  }
  setFunc(n - 8, 8, true)

  // Place data bits (right-to-left 2-column zigzag)
  let bitIdx = 0
  const totalBits = codewords.length * 8
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx
        if (func[r * n + c]) continue
        const bit = bitIdx < totalBits ? (codewords[bitIdx >> 3]! >> (7 - (bitIdx & 7))) & 1 : 0
        base[r * n + c] = bit
        bitIdx++
      }
    }
  }

  const writeFormat = (m: Uint8Array, mask: number) => {
    const bits = formatBits(mask)
    const bit = (i: number) => (bits >> i) & 1
    // Top-left strip (MSB=14 near (8,0) .. LSB=0 near (0,8))
    const coords1: [number, number][] = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
    ]
    for (let i = 0; i < 15; i++) {
      const [r, c] = coords1[i]!
      m[r * n + c] = bit(14 - i)
    }
    // Bottom-left (MSB 14..8) & Top-right (LSB 7..0)
    for (let i = 0; i < 7; i++) m[(n - 1 - i) * n + 8] = bit(14 - i)
    for (let i = 0; i < 8; i++) m[8 * n + (n - 8 + i)] = bit(7 - i)
  }

  const penalty = (m: Uint8Array) => {
    let score = 0
    let dark = 0
    for (let r = 0; r < n; r++) {
      let runR = 1
      let runC = 1
      for (let c = 0; c < n; c++) {
        const vr = m[r * n + c]!
        dark += vr
        if (c > 0) {
          if (vr === m[r * n + c - 1]) runR++
          else {
            if (runR >= 5) score += 3 + (runR - 5)
            runR = 1
          }
          if (m[c * n + r] === m[(c - 1) * n + r]) runC++
          else {
            if (runC >= 5) score += 3 + (runC - 5)
            runC = 1
          }
        }
        if (r < n - 1 && c < n - 1) {
          const sum = vr + m[r * n + c + 1]! + m[(r + 1) * n + c]! + m[(r + 1) * n + c + 1]!
          if (sum === 0 || sum === 4) score += 3
        }
      }
      if (runR >= 5) score += 3 + (runR - 5)
      if (runC >= 5) score += 3 + (runC - 5)
    }
    const pct = Math.abs((dark * 100) / (n * n) - 50)
    return score + Math.floor(pct / 5) * 10
  }

  let best = base
  let bestScore = Infinity
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.slice()
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!func[r * n + c] && maskBit(mask, r, c)) candidate[r * n + c]! ^= 1
      }
    }
    writeFormat(candidate, mask)
    const s = penalty(candidate)
    if (s < bestScore) {
      bestScore = s
      best = candidate
    }
  }
  return { size: n, modules: best }
}

/** 文字列から QR マトリクスを生成する (最大 106 UTF-8 バイト) */
export function encodeQr(text: string): { size: number; modules: Uint8Array } {
  const bytes = new TextEncoder().encode(text)
  const spec = VERSIONS.find((v) => bytes.length + 2 <= v.dataCodewords)
  if (!spec) throw new Error('QR コードの最大長を超えています')
  return buildMatrix(encodeData(bytes, spec), spec)
}

/** ペアリング用 QR コードの SVG データ URL を返す (DOM へ安全に <img src> で表示できる) */
export function qrSvgDataUrl(text: string): string {
  const { size, modules } = encodeQr(text)
  const quiet = 3
  const total = size + quiet * 2
  const parts: string[] = []
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r * size + c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path d="${parts.join('')}" fill="#111"/></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
