// アプリに束ねたライブラリのライセンス文を、配布物に入れる 1 つのファイルにまとめる (npm run build の最後に実行)。
// 対象は、画面とプリロードのコードが import しているパッケージと、それが依存するパッケージ。
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const output = join(root, 'out/THIRD_PARTY_LICENSES.txt')
const models = JSON.parse(await readFile(join(root, 'scripts/models.json'), 'utf8'))

/** src の中で import しているパッケージ名 (node: と electron と相対パスを除く) */
async function importedPackages() {
  const names = new Set()
  for (const folder of ['src/renderer', 'src/preload', 'src/shared', 'src/main']) {
    for (const file of await readdir(join(root, folder), { recursive: true })) {
      if (!/\.(ts|js|mjs)$/.test(file)) continue
      const code = await readFile(join(root, folder, file), 'utf8')
      // import type は配布物に残らないので数えない
      for (const [, typeOnly, spec] of code.matchAll(/^\s*import\s+(type\s)?[^'"]*?['"]([^'"]+)['"]/gm)) {
        if (typeOnly || spec.startsWith('.') || spec.startsWith('node:') || spec === 'electron') continue
        names.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0])
      }
    }
  }
  return names
}

/** 依存をたどって、使っているパッケージをすべて集める */
async function collect(names) {
  const found = new Map()
  const queue = [...names]
  while (queue.length) {
    const name = queue.shift()
    if (found.has(name)) continue
    const dir = join(root, 'node_modules', name)
    if (!existsSync(join(dir, 'package.json'))) throw new Error(`${name} が node_modules にありません (npm install)`)
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    const files = (await readdir(dir)).filter((f) => /^(licen[cs]e|notice|copying)/i.test(f)).sort()
    if (!files.some((f) => /^licen[cs]e/i.test(f))) throw new Error(`${name}: ライセンスのファイルが見つかりません`)
    found.set(name, { name, version: pkg.version, license: pkg.license, dir, files })
    queue.push(...Object.keys(pkg.dependencies ?? {}))
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}

const packages = await collect(await importedPackages())
const line = '='.repeat(78)
const parts = [
  'oVRCerlay に含まれる、ほかの人が作ったソフトウェアとそのライセンス',
  'Third-party software included in oVRCerlay',
  '',
  ...packages.map((p) => `- ${p.name} ${p.version} (${p.license})`),
  '- MediaPipe の認識モデル / MediaPipe models (Google):',
  ...models.map((m) => `    ${m.file}: https://storage.googleapis.com/mediapipe-models/${m.path}`),
  '    利用条件は各モデルのモデルカードを参照 / See the model cards:',
  '    https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker',
  '    https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker',
  '    https://ai.google.dev/edge/mediapipe/solutions/vision/hand_landmarker',
  '',
  'Electron と Chromium のライセンスは、同梱の LICENSE.electron.txt と LICENSES.chromium.html にあります。',
  'The licenses of Electron and Chromium are in LICENSE.electron.txt and LICENSES.chromium.html, shipped with the app.'
]
for (const p of packages) {
  for (const file of p.files) {
    parts.push('', line, `${p.name} ${p.version} — ${file}`, line, '', (await readFile(join(p.dir, file), 'utf8')).trim())
  }
}
await mkdir(dirname(output), { recursive: true })
await writeFile(output, parts.join('\n') + '\n')
console.log(`${output}: ${packages.map((p) => p.name).join(', ')}`)
