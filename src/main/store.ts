import { app } from 'electron'
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isNeutral, type Neutral } from '../shared/motion.ts'
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../shared/settings.ts'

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
      const data = JSON.parse(text)
      this.settings = mergeSettings(DEFAULT_SETTINGS, data.settings)
      this.neutral = isNeutral(data.neutral) ? data.neutral : null
    } catch (error) {
      console.error('settings.json が壊れているため初期設定で起動します', error)
      copyFileSync(this.file, `${this.file}.broken`)
    }
  }

  saveSoon() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.flush(), 400)
  }

  flush() {
    clearTimeout(this.timer)
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      // 書き込み中に落ちても元の設定が残るよう、別名で書いてから置き換える
      writeFileSync(`${this.file}.tmp`, JSON.stringify({ settings: this.settings, neutral: this.neutral }, null, 2))
      renameSync(`${this.file}.tmp`, this.file)
    } catch (error) {
      console.error('設定を保存できませんでした', error)
    }
  }
}
