import { join } from 'node:path'

// ビルドすると、メインプロセスは out/main/index.js の 1 ファイルにまとまる。
// ソースの置き場所に左右されないよう、ほかのファイルの場所はすべてここで決める
const OUT = join(import.meta.dirname, '..')

export const RENDERER_ROOT = join(OUT, 'renderer')
export const PRELOAD = join(OUT, 'preload/index.cjs')
export const ICON = join(OUT, '../resources/icon.png')
export const TRAY_TEMPLATE = join(OUT, '../resources/trayTemplate.png')
