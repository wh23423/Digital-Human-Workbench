import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/health': 'http://127.0.0.1:3001',
      '/api': 'http://127.0.0.1:3001',
      '/mcp': 'http://127.0.0.1:3001',
      '/storage': 'http://127.0.0.1:3001',
    },
  },
});
