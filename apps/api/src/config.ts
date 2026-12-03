import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { loadOrCreateLocalSecrets } from './security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../');
const envPath = path.join(repoRoot, '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

const defaultRuntimeRoot = path.join(repoRoot, 'runtime');
const runtimeRoot = process.env.RUNTIME_ROOT || defaultRuntimeRoot;
const dataDir = process.env.DATA_DIR || path.join(runtimeRoot, 'data');
const localSecrets = loadOrCreateLocalSecrets(dataDir);
const breezeVenvDir =
  process.env.BREEZE_VENV_DIR || path.join(runtimeRoot, 'breeze-tts-venv');
const defaultBreezePython =
  process.platform === 'win32'
    ? path.join(breezeVenvDir, 'Scripts', 'python.exe')
    : path.join(breezeVenvDir, 'bin', 'python');

function sanitizeAgentBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
  } catch {
    // fall through to default
  }
  return 'https://api.openai.com/v1';
}

const WEAK_PLACEHOLDER_SECRETS = new Set([
  'local-dev-worker-token',
  'local-dev-storage-signing-secret',
  'local-dev-storage-signing-secret-change-in-prod',
]);

function resolveStrongSecret(envVal: string | undefined, generated: string, name: string): string {
  const trimmed = envVal?.trim() || '';
  if (!trimmed) return generated;
  if (WEAK_PLACEHOLDER_SECRETS.has(trimmed)) {
    console.warn(
      `[@dh/api] Ignoring insecure default placeholder for ${name}; using auto-generated secret from ${path.join(dataDir, '.secrets.json')}`,
    );
    return generated;
  }
  return trimmed;
}

export const config = {
  repoRoot,
  runtimeRoot,
  storageDir: process.env.STORAGE_DIR || path.join(runtimeRoot, 'storage'),
  dataDir,
  tempDir: process.env.TEMP_DIR || path.join(runtimeRoot, 'temp'),
  bundlesDir: process.env.BUNDLES_DIR || path.join(runtimeRoot, 'bundles'),
  browsersDir: process.env.BROWSERS_DIR || path.join(runtimeRoot, 'browsers'),
  logsDir: process.env.LOGS_DIR || path.join(runtimeRoot, 'logs'),
  apiPort: Number(process.env.API_PORT || 3001),
  apiHost: process.env.API_HOST || '127.0.0.1',
  publicApiBase: process.env.PUBLIC_API_BASE || 'http://127.0.0.1:3001',
  apiAuthToken: process.env.API_AUTH_TOKEN || localSecrets.apiAuthToken,
  disableLocalAuth: process.env.DISABLE_LOCAL_AUTH === 'true',
  allowCustomProviderUrls: process.env.ALLOW_CUSTOM_PROVIDER_URLS === 'true',
  corsAllowedOrigins: process.env.CORS_ALLOWED_ORIGINS || '',
  maxUploadBytes: (() => {
    const n = Number(process.env.MAX_UPLOAD_BYTES);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 512 * 1024 * 1024;
  })(),
  secretMasterKey: localSecrets.masterKey,
  workerToken: resolveStrongSecret(
    process.env.WORKER_TOKEN,
    localSecrets.workerToken,
    'WORKER_TOKEN',
  ),
  storageSigningSecret: resolveStrongSecret(
    process.env.STORAGE_SIGNING_SECRET,
    localSecrets.storageSigningSecret,
    'STORAGE_SIGNING_SECRET',
  ),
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
  agentBaseUrl: sanitizeAgentBaseUrl(
    process.env.AGENT_BASE_URL || 'https://api.openai.com/v1',
  ),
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
