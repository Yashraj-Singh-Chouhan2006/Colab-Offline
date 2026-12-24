import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('prettier')) return 'prettier';
          if (id.includes('@codemirror') || id.includes('codemirror') || id.includes('@lezer')) {
            return 'codemirror';
          }
          if (id.includes('yjs') || id.includes('y-codemirror') || id.includes('lib0') || id.includes('y-protocols')) {
            return 'crdt';
          }
          if (id.includes('react')) return 'react';
          return undefined;
        },
      },
    },
  },
  server: {
    host: true,
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
        ws: true,
      },
      '/ws': {
        target: 'ws://localhost:4001',
        changeOrigin: true,
        ws: true,
      },
    },
  },
});
