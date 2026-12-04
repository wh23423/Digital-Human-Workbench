import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  config,
  isCompleteBreezeModelDir,
  refreshLocalBreezeConfig,
} from '../config.js';

export interface BreezeStatus {
  installed: boolean;
  running: boolean;
  modelLoaded: boolean;
  loading: boolean;
  device: string | null;
  gpuName: string | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  error: string | null;
  modelDownloaded?: boolean;
  breezeDir?: string;
  modelDir?: string;
}

let breezeProc: ChildProcess | null = null;
let startPromise: Promise<BreezeStatus> | null = null;

export function hasBreezeModelWeights(modelDir = config.breezeModelDir): boolean {
  if (!fs.existsSync(modelDir)) return false;
  if (!fs.existsSync(path.join(modelDir, 'config.json'))) return false;
  try {
    const entries = fs.readdirSync(modelDir);
    return entries.some((name) => name.endsWith('.safetensors') || name.endsWith('.bin'));
  } catch {
    return false;
  }
}

export function getBundledBreezeServerScriptPath(): string {
  return path.join(config.repoRoot, 'apps', 'api', 'scripts', 'breeze_workbench_server.py');
}

export function ensureBreezeServerScript(): boolean {
  const target = path.join(config.breezeDir, 'workbench_server.py');
  if (fs.existsSync(target)) return true;
  const bundled = getBundledBreezeServerScriptPath();
  if (fs.existsSync(bundled) && fs.existsSync(config.breezeDir)) {
    fs.copyFileSync(bundled, target);
    return true;
  }
  return false;
}

function isInstalled(): boolean {
  return (
    fs.existsSync(config.breezePython) &&
    fs.existsSync(path.join(config.breezeDir, 'breeze_infer')) &&
    ensureBreezeServerScript()
  );
}

function resolveBreezePort(): string {
  try {
    const parsed = new URL(config.breezeLocalUrl);
    if (parsed.port) return parsed.port;
    return parsed.protocol === 'https:' ? '443' : '80';
  } catch {
    return '7860';
  }
}

export async function getBreezeStatus(): Promise<BreezeStatus> {
  if (!isInstalled() || !isCompleteBreezeModelDir(config.breezeModelDir)) {
    refreshLocalBreezeConfig();
  }
  const installed = isInstalled();
  const modelDownloaded =
    isCompleteBreezeModelDir(config.breezeModelDir) || hasBreezeModelWeights();
  const baseMeta = {
    modelDownloaded,
    breezeDir: config.breezeDir,
    modelDir: config.breezeModelDir,
  };
  if (!installed) {
    return {
      installed: false,
      running: false,
      modelLoaded: false,
      loading: false,
      device: null,
      gpuName: null,
      vramUsedMb: null,
      vramTotalMb: null,
      error: null,
      ...baseMeta,
    };
  }

  try {
    const resp = await fetch(`${config.breezeLocalUrl}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      modelLoaded?: boolean;
      loading?: boolean;
      device?: string;
      gpuName?: string;
      vramUsedMb?: number;
      vramTotalMb?: number;
      error?: string | null;
    };
    return {
      installed: true,
      running: true,
      modelLoaded: Boolean(data.modelLoaded),
      loading: Boolean(data.loading),
      device: data.device ?? null,
      gpuName: data.gpuName ?? null,
      vramUsedMb: data.vramUsedMb ?? null,
      vramTotalMb: data.vramTotalMb ?? null,
      error: data.error ?? null,
      ...baseMeta,
    };
  } catch {
    return {
      installed: true,
      running: false,
      modelLoaded: false,
      loading: false,
      device: null,
      gpuName: null,
      vramUsedMb: null,
      vramTotalMb: null,
      error: null,
      ...baseMeta,
    };
  }
}

export async function startBreezeServer(loadModel = true): Promise<BreezeStatus> {
  if (!isInstalled()) {
    throw new Error(
      `Breeze TTS 2 本地服务尚未安装 (${config.breezeDir})，请先点击「部署到本地」或使用默认的 Breeze 云端模式。`,
    );
  }

  const current = await getBreezeStatus();
  if (current.running) {
    if (loadModel && !current.modelLoaded && !current.loading) {
      await fetch(`${config.breezeLocalUrl}/load`, {
        method: 'POST',
        signal: AbortSignal.timeout(180_000),
      });
      return getBreezeStatus();
    }
    return current;
  }

  if (startPromise) {
    return startPromise;
  }

  startPromise = (async () => {
    const logPath = path.join(config.logsDir, 'breeze-tts.log');
    const logFd = fs.openSync(logPath, 'a');
    const serverScript = path.join(config.breezeDir, 'workbench_server.py');

    breezeProc = spawn(config.breezePython, [serverScript], {
      cwd: config.breezeDir,
      env: {
        ...process.env,
        HF_HOME: config.hfHome,
        BREEZE_MODEL_DIR: config.breezeModelDir,
        BREEZE_PORT: resolveBreezePort(),
        PYTHONUNBUFFERED: '1',
      },
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    try {
      fs.closeSync(logFd);
    } catch {
      // ignore close error
    }

    breezeProc.on('exit', () => {
      breezeProc = null;
    });

    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const st = await getBreezeStatus();
      if (st.running) {
        if (loadModel && !st.modelLoaded) {
          await fetch(`${config.breezeLocalUrl}/load`, {
            method: 'POST',
            signal: AbortSignal.timeout(300_000),
          });
          return getBreezeStatus();
        }
        return st;
      }
      if (!breezeProc) {
        throw new Error('Breeze TTS 2 server exited during startup. Check breeze-tts.log');
      }
    }
    throw new Error('Breeze TTS 2 server timed out starting');
  })().finally(() => {
    startPromise = null;
  });

  return startPromise;
}

export async function unloadBreezeVram(): Promise<BreezeStatus> {
  const st = await getBreezeStatus();
  if (st.running) {
    await fetch(`${config.breezeLocalUrl}/unload`, { method: 'POST' });
  }
  return getBreezeStatus();
}

export async function stopBreezeServer(): Promise<BreezeStatus> {
  if (breezeProc) {
    breezeProc.kill();
    breezeProc = null;
  } else {
    const st = await getBreezeStatus();
    if (st.running) {
      try {
        await fetch(`${config.breezeLocalUrl}/shutdown`, {
          method: 'POST',
          signal: AbortSignal.timeout(3000),
        });
      } catch {
        // External process may not expose /shutdown
      }
    }
  }
  return getBreezeStatus();
}

process.on('exit', () => {
  if (breezeProc) {
    try {
      breezeProc.kill();
    } catch {
      // ignore
    }
  }
});
