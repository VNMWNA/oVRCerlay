// MediaPipe の WASM と認識モデルをアプリ同梱用フォルダへ用意する。
// 実行時に外部通信をしないため、ビルド前に一度だけ取得しておく。
// --check: 何も変更せず、揃っているかだけを確かめる (ビルドの前に実行される)
import { createHash } from 'node:crypto'
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dest = join(root, 'src/renderer/public/mediapipe')
const wasm = join(root, 'node_modules/@mediapipe/tasks-vision/wasm')
const base = 'https://storage.googleapis.com/mediapipe-models'

const models = JSON.parse(await readFile(join(root, 'scripts/models.json'), 'utf8'))
const hash = (b) => createHash('sha256').update(b).digest('hex')
const hashOf = (file) => readFile(file).then(hash, () => '')

async function findProblems() {
  const problems = []
  const names = await readdir(wasm).catch(() => [])
  if (!names.length) problems.push('@mediapipe/tasks-vision が入っていません (npm install)')
  for (const name of new Set([...names, ...(await readdir(join(dest, 'wasm')).catch(() => []))])) {
    if ((await hashOf(join(wasm, name))) !== (await hashOf(join(dest, 'wasm', name)))) problems.push(`wasm/${name}`)
  }
  for (const { file, sha256 } of models) if ((await hashOf(join(dest, 'models', file))) !== sha256) problems.push(`models/${file}`)
  return problems
}

if (!process.argv.includes('--check')) {
  // ライブラリの更新で使われなくなったファイルを残さない
  await rm(join(dest, 'wasm'), { recursive: true, force: true })
  await mkdir(join(dest, 'models'), { recursive: true })
  await cp(wasm, join(dest, 'wasm'), { recursive: true })
  console.log('wasm: copied')

  for (const { file, path, sha256 } of models) {
    const target = join(dest, 'models', file)
    if ((await hashOf(target)) === sha256) {
      console.log(`${file}: ok`)
      continue
    }
    const res = await fetch(`${base}/${path}`)
    if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`)
    const data = Buffer.from(await res.arrayBuffer())
    if (hash(data) !== sha256) throw new Error(`${file}: ハッシュ不一致 (${hash(data)})`)
    await writeFile(target, data)
    console.log(`${file}: downloaded`)
  }
}

const problems = await findProblems()
if (problems.length) {
  console.error(`認識に必要なファイルが揃っていません。npm run setup を実行してください。\n${problems.map((p) => `  ${p}`).join('\n')}`)
  process.exit(1)
}
