import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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

export interface CustomBreezePaths {
  breezeDir?: string;
  breezeVenvDir?: string;
  breezePython?: string;
  breezeModelDir?: string;
}

function getCustomBreezePathsFile(): string {
  return path.join(dataDir, 'local-breeze-paths.json');
}

function loadCustomBreezePaths(): CustomBreezePaths {
  try {
    const file = getCustomBreezePathsFile();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const clean = (v: unknown) =>
      typeof v === 'string' && v.trim() ? v.trim() : undefined;
    return {
      breezeDir: clean(parsed.breezeDir),
      breezeVenvDir: clean(parsed.breezeVenvDir),
      breezePython: clean(parsed.breezePython),
      breezeModelDir: clean(parsed.breezeModelDir),
    };
  } catch {
    return {};
  }
}

export function isCompleteBreezeModelDir(modelDir: string): boolean {
  try {
    if (!modelDir || !fs.existsSync(modelDir)) return false;
    if (!fs.existsSync(path.join(modelDir, 'config.json'))) return false;
    const indexFile = path.join(modelDir, 'model.safetensors.index.json');
    if (fs.existsSync(indexFile)) {
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as {
        weight_map?: Record<string, string>;
      };
      const files = new Set(Object.values(parsed.weight_map || {}));
      if (files.size === 0) return false;
      for (const wf of files) {
        const full = path.join(modelDir, wf);
        if (!fs.existsSync(full) || fs.statSync(full).size < 1024 * 1024) {
          return false;
        }
      }
      return true;
    }
    const singleSafe = path.join(modelDir, 'model.safetensors');
    if (fs.existsSync(singleSafe) && fs.statSync(singleSafe).size >= 1024 * 1024) {
      return true;
    }
    const singleBin = path.join(modelDir, 'pytorch_model.bin');
    if (fs.existsSync(singleBin) && fs.statSync(singleBin).size >= 1024 * 1024) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function findHfCachedBreezeModel(hfRoot: string): string | null {
  try {
    const repoFolders = [
      path.join(hfRoot, 'hub', 'models--BreezeBlue--Breeze-TTS-2', 'snapshots'),
      path.join(hfRoot, 'models--BreezeBlue--Breeze-TTS-2', 'snapshots'),
    ];
    for (const snapRoot of repoFolders) {
      if (!fs.existsSync(snapRoot)) continue;
      const snaps = fs
        .readdirSync(snapRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const full = path.join(snapRoot, d.name);
          let mtime = 0;
          try {
            mtime = fs.statSync(full).mtimeMs;
          } catch {
            // ignore
          }
          return { full, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const s of snaps) {
        if (isCompleteBreezeModelDir(s.full)) {
          return s.full;
        }
      }
    }
  } catch {
    // ignore inaccessible cache paths
  }
  return null;
}

function getWindowsRuntimeRoots(): string[] {
  if (process.platform !== 'win32') return [defaultRuntimeRoot];
  const drives = ['E', 'D', 'C', 'F', 'G', 'H'];
  const roots: string[] = [];
  for (const d of drives) {
    const candidate = `${d}:\\DigitalHumanRuntime`;
    try {
      if (fs.existsSync(candidate)) roots.push(candidate);
    } catch {
      // ignore unmounted drive
    }
  }
  roots.push(defaultRuntimeRoot);
  return roots;
}

function isIsolatedTempRuntime(): boolean {
  const normalizedRuntime = path.resolve(runtimeRoot).toLowerCase();
  const normalizedTmp = path.resolve(os.tmpdir()).toLowerCase();
  return normalizedRuntime.startsWith(normalizedTmp);
}

function resolveBreezePaths(): {
  breezeBaseRoot: string;
  breezeDir: string;
  breezeVenvDir: string;
  breezePython: string;
  breezeModelDir: string;
  pipCacheDir: string;
  hfHome: string;
} {
  const custom = loadCustomBreezePaths();
  const isolated = isIsolatedTempRuntime();
  const searchRoots = isolated ? [runtimeRoot] : [runtimeRoot, ...getWindowsRuntimeRoots()];
  const dedupRoots = Array.from(new Set(searchRoots.map((r) => path.resolve(r))));

  // 1. Source dir
  let breezeDir =
    custom.breezeDir ||
    process.env.BREEZE_DIR?.trim() ||
    '';
  if (!breezeDir) {
    for (const root of dedupRoots) {
      const cand = path.join(root, 'breeze-tts');
      if (fs.existsSync(path.join(cand, 'breeze_infer'))) {
        breezeDir = cand;
        break;
      }
    }
  }

  // 2. Venv & Python
  let breezeVenvDir =
    custom.breezeVenvDir ||
    process.env.BREEZE_VENV_DIR?.trim() ||
    '';
  let breezePython =
    custom.breezePython ||
    process.env.BREEZE_PYTHON?.trim() ||
    '';
  if (!breezePython) {
    const pyRel = process.platform === 'win32'
      ? path.join('Scripts', 'python.exe')
      : path.join('bin', 'python');
    if (breezeVenvDir) {
      breezePython = path.join(breezeVenvDir, pyRel);
    } else {
      for (const root of dedupRoots) {
        const venvCand = path.join(root, 'breeze-tts-venv');
        const pyCand = path.join(venvCand, pyRel);
        if (fs.existsSync(pyCand)) {
          breezeVenvDir = venvCand;
          breezePython = pyCand;
          break;
        }
      }
    }
  }

  // 3. Model weights dir (supports standalone model dir & HuggingFace cache)
  let breezeModelDir =
    custom.breezeModelDir ||
    process.env.BREEZE_MODEL_DIR?.trim() ||
    '';
  if (!breezeModelDir) {
    for (const root of dedupRoots) {
      const modelCand = path.join(root, 'models', 'Breeze-TTS-2');
      if (isCompleteBreezeModelDir(modelCand)) {
        breezeModelDir = modelCand;
        break;
      }
    }
  }
  if (!breezeModelDir && !isolated) {
    const hfRoots = [
      process.env.HF_HOME?.trim() || '',
      ...dedupRoots.map((r) => path.join(r, 'hf-cache')),
      path.join(os.homedir(), '.cache', 'huggingface'),
    ].filter(Boolean);
    for (const hfRoot of hfRoots) {
      const cached = findHfCachedBreezeModel(hfRoot);
      if (cached) {
        breezeModelDir = cached;
        break;
      }
    }
  }

  const breezeBaseRoot =
    (breezeDir && path.dirname(breezeDir)) ||
    (breezeVenvDir && path.dirname(breezeVenvDir)) ||
    runtimeRoot;

  if (!breezeDir) breezeDir = path.join(breezeBaseRoot, 'breeze-tts');
  if (!breezeVenvDir) breezeVenvDir = path.join(breezeBaseRoot, 'breeze-tts-venv');
  if (!breezePython) {
    breezePython =
      process.platform === 'win32'
        ? path.join(breezeVenvDir, 'Scripts', 'python.exe')
        : path.join(breezeVenvDir, 'bin', 'python');
  }
  if (!breezeModelDir) {
    breezeModelDir = path.join(breezeBaseRoot, 'models', 'Breeze-TTS-2');
  }

  const pipCacheDir =
    process.env.PIP_CACHE_DIR?.trim() || path.join(breezeBaseRoot, 'pip-cache');
  const hfHome =
    process.env.HF_HOME?.trim() || path.join(breezeBaseRoot, 'hf-cache');

  return {
    breezeBaseRoot,
    breezeDir,
    breezeVenvDir,
    breezePython,
    breezeModelDir,
    pipCacheDir,
    hfHome,
  };
}

const initialBreeze = resolveBreezePaths();
const breezeVenvDir = initialBreeze.breezeVenvDir;
const defaultBreezePython = initialBreeze.breezePython;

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
  breezeDir: initialBreeze.breezeDir,
  breezeVenvDir,
  breezePython: defaultBreezePython,
  breezeModelDir: initialBreeze.breezeModelDir,
  pipCacheDir: initialBreeze.pipCacheDir,
  hfHome: initialBreeze.hfHome,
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

export function refreshLocalBreezeConfig(): {
  breezeDir: string;
  breezeVenvDir: string;
  breezePython: string;
  breezeModelDir: string;
  pipCacheDir: string;
  hfHome: string;
} {
  const next = resolveBreezePaths();
  config.breezeDir = next.breezeDir;
  config.breezeVenvDir = next.breezeVenvDir;
  config.breezePython = next.breezePython;
  config.breezeModelDir = next.breezeModelDir;
  config.pipCacheDir = next.pipCacheDir;
  config.hfHome = next.hfHome;
  return {
    breezeDir: next.breezeDir,
    breezeVenvDir: next.breezeVenvDir,
    breezePython: next.breezePython,
    breezeModelDir: next.breezeModelDir,
    pipCacheDir: next.pipCacheDir,
    hfHome: next.hfHome,
  };
}

export function saveCustomBreezePaths(patch: CustomBreezePaths): void {
  const existing = loadCustomBreezePaths();
  const merged: CustomBreezePaths = { ...existing };
  for (const key of ['breezeDir', 'breezeVenvDir', 'breezePython', 'breezeModelDir'] as const) {
    if (key in patch) {
      const val = patch[key]?.trim();
      if (val) merged[key] = val;
      else delete merged[key];
    }
  }
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(getCustomBreezePathsFile(), JSON.stringify(merged, null, 2), 'utf8');
  refreshLocalBreezeConfig();
}

export function computeInstanceId(): string {
  const entryPath = path.join(config.repoRoot, 'apps', 'api', 'dist', 'index.js');
  let mtime = 'dev';
  try {
    if (fs.existsSync(entryPath)) {
      mtime = String(Math.floor(fs.statSync(entryPath).mtimeMs));
    }
  } catch {
    // ignore
  }
  return crypto
    .createHash('sha256')
    .update(`${path.resolve(config.repoRoot).toLowerCase()}|${mtime}`)
    .digest('hex')
    .slice(0, 16);
}
