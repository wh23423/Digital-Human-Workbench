import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../');
const envPath = path.join(repoRoot, '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

const defaultRuntimeRoot =
  process.platform === 'win32' && fs.existsSync('E:/')
    ? 'E:/DigitalHumanRuntime'
    : path.join(repoRoot, 'runtime');
const runtimeRoot = process.env.RUNTIME_ROOT || defaultRuntimeRoot;
const breezeVenvDir =
  process.env.BREEZE_VENV_DIR || path.join(runtimeRoot, 'breeze-tts-venv');
const defaultBreezePython =
  process.platform === 'win32'
    ? path.join(breezeVenvDir, 'Scripts', 'python.exe')
    : path.join(breezeVenvDir, 'bin', 'python');

export const config = {
  repoRoot,
  runtimeRoot,
  storageDir: process.env.STORAGE_DIR || path.join(runtimeRoot, 'storage'),
  dataDir: process.env.DATA_DIR || path.join(runtimeRoot, 'data'),
  tempDir: process.env.TEMP_DIR || path.join(runtimeRoot, 'temp'),
  bundlesDir: process.env.BUNDLES_DIR || path.join(runtimeRoot, 'bundles'),
  browsersDir: process.env.BROWSERS_DIR || path.join(runtimeRoot, 'browsers'),
  logsDir: process.env.LOGS_DIR || path.join(runtimeRoot, 'logs'),
  apiPort: Number(process.env.API_PORT || 3001),
  apiHost: process.env.API_HOST || '127.0.0.1',
  publicApiBase: process.env.PUBLIC_API_BASE || 'http://127.0.0.1:3001',
  workerToken: process.env.WORKER_TOKEN || 'local-dev-worker-token',
  storageSigningSecret:
    process.env.STORAGE_SIGNING_SECRET || 'local-dev-storage-signing-secret',
  breezeLocalUrl: process.env.BREEZE_LOCAL_URL || 'http://127.0.0.1:7860',
  breezeDir: process.env.BREEZE_DIR || path.join(runtimeRoot, 'breeze-tts'),
  breezeVenvDir,
  breezePython: process.env.BREEZE_PYTHON || defaultBreezePython,
  breezeModelDir:
    process.env.BREEZE_MODEL_DIR || path.join(runtimeRoot, 'models', 'Breeze-TTS-2'),
  pipCacheDir: process.env.PIP_CACHE_DIR || path.join(runtimeRoot, 'pip-cache'),
  hfHome: process.env.HF_HOME || path.join(runtimeRoot, 'hf-cache'),
  breezeApiKey: process.env.BREEZE_API_KEY || '',
  breezeApiBase: (
    process.env.BREEZE_API_BASE ||
    process.env.BREEZE_BASE_URL ||
    'https://api.breeze.blue'
  ).replace(/\/+$/, ''),
  breezeCloudTimeoutMs: (() => {
    const n = Number(process.env.BREEZE_CLOUD_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? n : 120000;
  })(),
  heygenApiKey: process.env.HEYGEN_API_KEY || '',
  heygenApiBase: (process.env.HEYGEN_API_BASE || 'https://api.heygen.com').replace(
    /\/+$/,
    '',
  ),
  heygenPollIntervalMs: (() => {
    const n = Number(process.env.HEYGEN_POLL_INTERVAL_MS);
    return Number.isFinite(n) && n > 0 ? n : 3000;
  })(),
  heygenTimeoutMs: (() => {
    const n = Number(process.env.HEYGEN_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? n : 120000;
  })(),
  falKey: process.env.FAL_KEY || '',
  agentApiKey: process.env.AGENT_API_KEY || '',
  agentBaseUrl: process.env.AGENT_BASE_URL || 'https://api.openai.com/v1',
  agentModel: process.env.AGENT_MODEL || 'gpt-4o-mini',
};

for (const dir of [
  config.runtimeRoot,
  config.storageDir,
  config.dataDir,
  config.tempDir,
  config.bundlesDir,
  config.browsersDir,
  config.logsDir,
]) {
  fs.mkdirSync(dir, { recursive: true });
}
