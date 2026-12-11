import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
export default defineConfig({
  plugins: [vue()],
  server: { port: 5173, proxy: { '/api': { target: 'http://127.0.0.1:3100', ws: true }, '/oauth': 'http://127.0.0.1:3100', '/.well-known': 'http://127.0.0.1:3100', '/mcp': 'http://127.0.0.1:3100' } },
  build: { chunkSizeWarningLimit: 1800, rollupOptions: { output: { manualChunks: { editor: ['monaco-editor'], terminal: ['@xterm/xterm', '@xterm/addon-fit'], ui: ['element-plus'] } } } }
});
