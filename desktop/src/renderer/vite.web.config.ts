import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

// Browser preview of the renderer on a fake `window.wanli`; no Electron involved.
export default defineConfig({
  root: import.meta.dirname,
  base: './',
  plugins: [react()],
  server: { port: 5174, strictPort: true },
  build: {
    outDir: resolve(import.meta.dirname, '../../out/web'),
    emptyOutDir: true,
    rollupOptions: { input: resolve(import.meta.dirname, 'preview.html') },
  },
})
