// MediaPipe の WASM と認識モデルをアプリ同梱用フォルダへ用意する。
// 実行時に外部通信をしないため、ビルド前に一度だけ取得しておく。
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dest = join(root, 'src/renderer/public/mediapipe')
const base = 'https://storage.googleapis.com/mediapipe-models'

const models = JSON.parse(await readFile(join(root, 'scripts/models.json'), 'utf8'))

await mkdir(join(dest, 'models'), { recursive: true })
await cp(join(root, 'node_modules/@mediapipe/tasks-vision/wasm'), join(dest, 'wasm'), { recursive: true })
console.log('wasm: copied')

for (const { file, path, sha256 } of models) {
  const target = join(dest, 'models', file)
  let data = await readFile(target).catch(() => null)
  const hash = (b) => createHash('sha256').update(b).digest('hex')
  if (data && hash(data) === sha256) {
    console.log(`${file}: ok`)
    continue
  }
  const res = await fetch(`${base}/${path}`)
  if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`)
  data = Buffer.from(await res.arrayBuffer())
  if (hash(data) !== sha256) throw new Error(`${file}: ハッシュ不一致 (${hash(data)})`)
  await writeFile(target, data)
  console.log(`${file}: downloaded`)
}
