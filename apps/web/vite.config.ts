import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function readDevAuthToken(): string {
  if (process.env.API_AUTH_TOKEN?.trim()) return process.env.API_AUTH_TOKEN.trim();
  const runtimeRoot = process.env.RUNTIME_ROOT || path.join(repoRoot, 'runtime');
  const secretsPath = path.join(runtimeRoot, 'data', '.secrets.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8')) as {
      apiAuthToken?: string;
    };
    return typeof parsed.apiAuthToken === 'string' ? parsed.apiAuthToken : '';
  } catch {
    return '';
  }
}

const proxyWithAuth: ProxyOptions = {
  target: 'http://127.0.0.1:3001',
  configure(proxy) {
    proxy.on('proxyReq', (proxyReq) => {
      const token = readDevAuthToken();
      if (token) {
        proxyReq.setHeader('X-Workbench-Token', token);
      }
    });
  },
};

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/health': 'http://127.0.0.1:3001',
      '/api': proxyWithAuth,
      '/mcp': proxyWithAuth,
      '/storage': 'http://127.0.0.1:3001',
    },
  },
});
