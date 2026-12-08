import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'

const page = (name: string) => resolve(import.meta.dirname, `src/renderer/${name}/index.html`)

export default defineConfig({
  main: {
    build: { rollupOptions: { input: resolve(import.meta.dirname, 'src/main/index.ts') } }
  },
  preload: {
    build: {
      rollupOptions: {
        input: resolve(import.meta.dirname, 'src/preload/index.ts'),
        // sandbox 有効のプリロードは CommonJS でなければ読み込めない
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  renderer: {
    root: resolve(import.meta.dirname, 'src/renderer'),
    publicDir: resolve(import.meta.dirname, 'src/renderer/public'),
    build: {
      rollupOptions: {
        input: {
          overlay: page('overlay'),
          control: page('control'),
          tracker: page('tracker'),
          calibration: page('calibration'),
          obs: page('obs')
        }
      }
    }
  }
})
