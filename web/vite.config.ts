import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const api = process.env.API_ORIGIN || 'http://127.0.0.1:8080'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: { '/api': api, '/control': api },
  },
  build: {
    rolldownOptions: { input: ['index.html', 'ops/index.html'] },
  },
})
