import { app } from 'electron'
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isRecord } from '../../shared/guards.ts'
import { isNeutral, type Neutral } from '../../shared/neutral.ts'
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../shared/settings.ts'

/** ウイルス対策ソフトなどが一瞬つかんでいるだけなら、少し待てば置き換えられる */
function replaceFile(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return renameSync(from, to)
    } catch (error) {
      const { code = '' } = error as NodeJS.ErrnoException
      if (attempt === 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw error
      // 終了処理からも呼ばれるので、非同期にはできない
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 20)
    }
  }
}

/** 設定を userData/settings.json に保存する */
export class Store {
  settings: Settings = structuredClone(DEFAULT_SETTINGS)
  neutral: Neutral | null = null
  private readonly file = join(app.getPath('userData'), 'settings.json')
  private timer: NodeJS.Timeout | undefined

  load() {
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch {
      return
    }
    try {
      const data: unknown = JSON.parse(text)
      if (!isRecord(data)) throw new Error('設定の形式ではありません')
      this.settings = mergeSettings(DEFAULT_SETTINGS, data.settings)
      this.neutral = isNeutral(data.neutral) ? data.neutral : null
    } catch (error) {
      console.error('settings.json が壊れているため初期設定で起動します', error)
      try {
        copyFileSync(this.file, `${this.file}.broken`)
      } catch (e) {
        console.error('壊れた settings.json の控えを残せませんでした', e)
      }
    }
  }

  saveSoon() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.flush(), 400)
  }

  flush() {
    clearTimeout(this.timer)
    const temporary = `${this.file}.tmp`
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      // 書き込み中に落ちても元の設定が残るよう、別名で書いてから置き換える
      writeFileSync(temporary, JSON.stringify({ settings: this.settings, neutral: this.neutral }, null, 2))
      replaceFile(temporary, this.file)
    } catch (error) {
      console.error('設定を保存できませんでした', error)
      try {
        rmSync(temporary, { force: true })
      } catch {
        // 次の保存で上書きされる
      }
    }
  }
}
