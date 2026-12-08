import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'

const unity = join(import.meta.dirname, '../unity')
const NAME = 'com.vnmwna.ovrcerlay-exporter'

/** .unitypackage (GUID ごとのフォルダを固めた tar.gz) を、Unity 内のパス → 内容 にする */
function unpack(data: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(data)
  const entries = new Map<string, Buffer>()
  for (let at = 0; tar[at]; ) {
    const size = parseInt(tar.toString('latin1', at + 124, at + 136), 8)
    entries.set(tar.toString('latin1', at, at + 100).replace(/\0.*$/s, ''), tar.subarray(at + 512, at + 512 + size))
    at += 512 + Math.ceil(size / 512) * 512
  }
  const files = new Map<string, Buffer>()
  for (const [name, path] of entries) {
    if (!name.endsWith('/pathname')) continue
    const asset = entries.get(name.replace('pathname', 'asset'))
    if (asset) files.set(path.toString(), asset)
    files.set(`${path}.meta`, entries.get(name.replace('pathname', 'asset.meta'))!)
  }
  return files
}

const files = unpack(readFileSync(join(unity, 'oVRCerlayExporter.unitypackage')))
const nested = `Packages/${NAME}/Editor/NdmfVrmExporter.unitypackage`

test('Unity パッケージ: 配るファイルが、ツールの今のコードと一致する', () => {
  const folder = join(unity, NAME)
  const sources = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((f) => statSync(join(folder, f)).isFile())
  const path = (f: string) => `Packages/${NAME}/${f.split(sep).join('/')}`
  const hint = 'npm run unity で作り直して、unity/oVRCerlayExporter.unitypackage もコミットしてください'
  assert.deepEqual([...files.keys()].filter((f) => !f.startsWith(nested)).sort(), sources.map(path).sort(), hint)
  for (const f of sources) assert.ok(files.get(path(f))!.equals(readFileSync(join(folder, f))), `${f} が古いままです。${hint}`)
})

test('Unity パッケージ: NDMF VRM Exporter をライセンス文ごと同梱している', () => {
  const inner = unpack(files.get(nested)!)
  const base = 'Packages/com.github.hkrn.ndmf-vrm-exporter/'
  assert.equal(JSON.parse(inner.get(`${base}package.json`)!.toString()).name, 'com.github.hkrn.ndmf-vrm-exporter')
  assert.match([...inner].find(([f]) => /\/LICENSE[^/]*$/.test(f) && !f.endsWith('.meta'))?.[1].toString() ?? '', /Mozilla Public License/)
})
