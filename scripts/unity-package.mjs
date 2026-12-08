// Unity の書き出しツールと、それが使う NDMF VRM Exporter を1つの .unitypackage にまとめる。
// 古い NDMF のプロジェクトを壊さないよう、NDMF VRM Exporter は入れ子のまま渡し、ツールが条件を見て展開する。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const output = join(root, 'release/oVRCerlayExporter.unitypackage')
// MPL-2.0。改変せず、ライセンス文ごと同梱する
const exporter = {
  name: 'com.github.hkrn.ndmf-vrm-exporter',
  url: 'https://github.com/hkrn/ndmf-vrm-exporter/releases/download/1.5.0/com.github.hkrn.ndmf-vrm-exporter-1.5.0.zip',
  sha256: 'acda4babb3df4ff8f11134057a744ded860fef6272c920316d3d70f1f555b26d'
}
// Git Bash の tar は zip を開けないので、Windows 標準のものを使う
const tar = (...args) => execFileSync(join(process.env.SystemRoot, 'System32/tar.exe'), args)

const temp = await mkdtemp(join(tmpdir(), 'ovrcerlay-'))
try {
  const res = await fetch(exporter.url)
  if (!res.ok) throw new Error(`NDMF VRM Exporter: HTTP ${res.status}`)
  const zip = Buffer.from(await res.arrayBuffer())
  const hash = createHash('sha256').update(zip).digest('hex')
  if (hash !== exporter.sha256) throw new Error(`NDMF VRM Exporter: ハッシュ不一致 (${hash})`)
  const source = join(temp, 'exporter')
  await mkdir(source)
  await writeFile(join(temp, 'exporter.zip'), zip)
  tar('-xf', join(temp, 'exporter.zip'), '-C', source)

  async function pack(folder, name, target) {
    const staging = await mkdtemp(join(temp, 'package-'))
    const guids = new Set()
    const files = (await readdir(folder, { recursive: true })).filter((f) => f.endsWith('.meta'))
    for (const meta of files) {
      const path = meta.slice(0, -'.meta'.length)
      const guid = /^guid: ([0-9a-f]{32})\s*$/m.exec(await readFile(join(folder, meta), 'utf8'))?.[1]
      if (!guid || guids.has(guid)) throw new Error(`${name}/${meta}: GUID がないか、重複しています`)
      guids.add(guid)
      const entry = join(staging, guid)
      await mkdir(entry, { recursive: true })
      await cp(join(folder, meta), join(entry, 'asset.meta'))
      await writeFile(join(entry, 'pathname'), `Packages/${name}/${path.split(sep).join('/')}`)
      if ((await stat(join(folder, path))).isFile()) await cp(join(folder, path), join(entry, 'asset'))
    }
    tar('--format', 'ustar', '-czf', target, '-C', staging, ...guids)
    console.log(`${name}: ${files.length}`)
  }
  const tool = join(temp, 'tool')
  await cp(join(root, 'unity/com.vnmwna.ovrcerlay-exporter'), tool, { recursive: true })
  const nested = join(tool, 'Editor/NdmfVrmExporter.unitypackage')
  await pack(source, exporter.name, nested)
  await writeFile(nested + '.meta', 'fileFormatVersion: 2\nguid: 5d0c1f0e7b4a4c53a6b1d27f93e8c640\nDefaultImporter:\n  externalObjects: {}\n  userData: \n  assetBundleName: \n  assetBundleVariant: \n')

  await mkdir(dirname(output), { recursive: true })
  await pack(tool, 'com.vnmwna.ovrcerlay-exporter', output)
  console.log(output)
} finally {
  await rm(temp, { recursive: true, force: true })
}
