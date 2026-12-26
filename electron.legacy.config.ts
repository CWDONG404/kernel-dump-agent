import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    build: {
      outDir: resolve(__dirname, '.tmp/legacy-out/main'),
      externalizeDeps: false,
      rolldownOptions: {
        input: resolve(__dirname, 'src/main/index.ts')
      }
    }
  },
  preload: {
    build: {
      outDir: resolve(__dirname, '.tmp/legacy-out/preload'),
      externalizeDeps: false,
      rolldownOptions: {
        input: resolve(__dirname, 'src/preload/index.ts'),
        output: {
          format: 'cjs',
          entryFileNames: 'index.cjs'
        }
      }
    }
  },
  renderer: {
    base: './',
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react()],
    build: {
      outDir: resolve(__dirname, '.tmp/legacy-out/renderer'),
      rolldownOptions: {
        input: resolve(__dirname, 'src/renderer/index.html')
      }
    }
  }
})
