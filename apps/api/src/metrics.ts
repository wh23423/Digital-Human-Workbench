import { type ChildProcess, execFile, spawn } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SystemMetrics {
  timestamp: string;
  cpuPercent: number;
  cpuCores: number;
  ramUsedMb: number;
  ramTotalMb: number;
  ramPercent: number;
  gpuProbeDone: boolean;
  gpuAvailable: boolean;
  gpuName: string | null;
  gpuUtilPercent: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  vramPercent: number | null;
  gpuTempC: number | null;
  refreshMs: number;
}

interface GpuSnapshot {
  gpuProbeDone: boolean;
  gpuAvailable: boolean;
  gpuName: string | null;
  gpuUtilPercent: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  vramPercent: number | null;
  gpuTempC: number | null;
}

const SAMPLE_INTERVAL_MS = 800;

let prevCpuTimes: { idle: number; total: number } | null = null;
let lastCpuPercent = 0;
let gpuSnapshot: GpuSnapshot = {
  gpuProbeDone: false,
  gpuAvailable: false,
  gpuName: null,
  gpuUtilPercent: null,
  vramUsedMb: null,
  vramTotalMb: null,
  vramPercent: null,
  gpuTempC: null,
};

let latestMetrics: SystemMetrics | null = null;
let gpuStreamProc: ChildProcess | null = null;
let gpuRestartTimer: ReturnType<typeof setTimeout> | null = null;
let samplerTimer: ReturnType<typeof setInterval> | null = null;
let started = false;
let gpuStreamFailedCount = 0;

type MetricsListener = (metrics: SystemMetrics) => void;
const listeners = new Set<MetricsListener>();

function readCpuTimes(): { idle: number; total: number } {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user +
      cpu.times.nice +
      cpu.times.sys +
      cpu.times.irq +
      cpu.times.idle;
  }
  return { idle, total };
}

function sampleCpuPercent(): number {
  const current = readCpuTimes();
  if (!prevCpuTimes) {
    prevCpuTimes = current;
    return lastCpuPercent;
  }

  const idleDelta = current.idle - prevCpuTimes.idle;
  const totalDelta = current.total - prevCpuTimes.total;
  prevCpuTimes = current;

  if (totalDelta <= 0) return lastCpuPercent;
  lastCpuPercent = Math.max(
    0,
    Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100)),
  );
  return lastCpuPercent;
}

function parseGpuCsvLine(line: string): GpuSnapshot | null {
  const parts = line.split(',').map((s) => s.trim());
  if (parts.length < 5) return null;
  const [name, utilStr, usedStr, totalStr, tempStr] = parts;
  const gpuUtilPercent = Number(utilStr);
  const vramUsedMb = Number(usedStr);
  const vramTotalMb = Number(totalStr);
  const gpuTempC = Number(tempStr);
  if (!Number.isFinite(vramTotalMb) && !Number.isFinite(gpuUtilPercent)) {
    return null;
  }
  const vramPercent =
    Number.isFinite(vramTotalMb) && vramTotalMb > 0
      ? Math.round((vramUsedMb / vramTotalMb) * 100)
      : 0;

  return {
    gpuProbeDone: true,
    gpuAvailable: true,
    gpuName: name || 'NVIDIA GPU',
    gpuUtilPercent: Number.isFinite(gpuUtilPercent) ? Math.round(gpuUtilPercent) : 0,
    vramUsedMb: Number.isFinite(vramUsedMb) ? Math.round(vramUsedMb) : 0,
    vramTotalMb: Number.isFinite(vramTotalMb) ? Math.round(vramTotalMb) : 0,
    vramPercent,
    gpuTempC: Number.isFinite(gpuTempC) ? Math.round(gpuTempC) : null,
  };
}

function buildSnapshot(updateCpu = true): SystemMetrics {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const ramTotalMb = Math.round(totalBytes / (1024 * 1024));
  const ramUsedMb = Math.round(usedBytes / (1024 * 1024));
  const ramPercent =
    ramTotalMb > 0 ? Math.round((ramUsedMb / ramTotalMb) * 100) : 0;

  const cpuPercent = updateCpu ? sampleCpuPercent() : lastCpuPercent;

  latestMetrics = {
    timestamp: new Date().toISOString(),
    cpuPercent,
    cpuCores: os.cpus().length,
    ramUsedMb,
    ramTotalMb,
    ramPercent,
    ...gpuSnapshot,
    refreshMs: SAMPLE_INTERVAL_MS,
  };
  return latestMetrics;
}

function broadcastSnapshot(): void {
  if (listeners.size === 0 || !latestMetrics) return;
  for (const listener of listeners) {
    try {
      listener(latestMetrics);
    } catch {
      // ignore closed subscriber
    }
  }
}

async function sampleGpuOnceFallback(): Promise<void> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      [
        '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 2500, windowsHide: true },
    );
    const firstLine = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    const parsed = firstLine ? parseGpuCsvLine(firstLine) : null;
    if (parsed) {
      gpuSnapshot = parsed;
      buildSnapshot(false);
      broadcastSnapshot();
      return;
    }
  } catch {
    // nvidia-smi unavailable
  }
  gpuSnapshot = {
    gpuProbeDone: true,
    gpuAvailable: false,
    gpuName: null,
    gpuUtilPercent: null,
    vramUsedMb: null,
    vramTotalMb: null,
    vramPercent: null,
    gpuTempC: null,
  };
  buildSnapshot(false);
  broadcastSnapshot();
}

function startGpuStream(): void {
  if (gpuStreamProc) return;
  let stdoutBuf = '';
  let receivedAny = false;

  try {
    const proc = spawn(
      'nvidia-smi',
      [
        '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
        '--format=csv,noheader,nounits',
        '-lms',
        String(SAMPLE_INTERVAL_MS),
      ],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      },
    );
    gpuStreamProc = proc;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      let updated = false;
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        const parsed = parseGpuCsvLine(line);
        if (parsed) {
          receivedAny = true;
          gpuStreamFailedCount = 0;
          gpuSnapshot = parsed;
          updated = true;
        }
      }
      if (updated) {
        buildSnapshot(false);
        broadcastSnapshot();
      }
    });

    proc.on('error', () => {
      gpuStreamProc = null;
      gpuSnapshot = {
        ...gpuSnapshot,
        gpuProbeDone: true,
        gpuAvailable: false,
      };
      buildSnapshot(false);
      broadcastSnapshot();
    });

    proc.on('exit', () => {
      if (gpuStreamProc === proc) {
        gpuStreamProc = null;
      }
      if (!receivedAny) {
        gpuStreamFailedCount += 1;
        void sampleGpuOnceFallback();
      }
      if (gpuStreamFailedCount < 3) {
        const delay = receivedAny ? 2000 : 10000;
        gpuRestartTimer = setTimeout(() => {
          gpuRestartTimer = null;
          startGpuStream();
        }, delay);
        gpuRestartTimer.unref?.();
      }
    });
  } catch {
    void sampleGpuOnceFallback();
  }
}

export function startMetricsCollector(): void {
  if (started) return;
  started = true;

  // Capture CPU baseline immediately so the first tick has a real delta
  prevCpuTimes = readCpuTimes();
  buildSnapshot(false);

  // Quick 250ms initial CPU warmup tick so first client sees live CPU%
  const warmup = setTimeout(() => {
    buildSnapshot(true);
    broadcastSnapshot();
  }, 250);
  warmup.unref?.();

  // Persistent zero-spawn-overhead NVML stream via nvidia-smi -lms
  startGpuStream();

  // Lightweight CPU/RAM sampler on same 800ms cadence
  samplerTimer = setInterval(() => {
    buildSnapshot(true);
    broadcastSnapshot();
  }, SAMPLE_INTERVAL_MS);
  samplerTimer.unref?.();
}

export function stopMetricsCollector(): void {
  if (samplerTimer) {
    clearInterval(samplerTimer);
    samplerTimer = null;
  }
  if (gpuRestartTimer) {
    clearTimeout(gpuRestartTimer);
    gpuRestartTimer = null;
  }
  if (gpuStreamProc) {
    try {
      gpuStreamProc.kill();
    } catch {
      // ignore
    }
    gpuStreamProc = null;
  }
  started = false;
}

export async function getSystemMetrics(): Promise<SystemMetrics> {
  if (!started) {
    startMetricsCollector();
  }
  return latestMetrics ?? buildSnapshot(false);
}

export function subscribeSystemMetrics(listener: MetricsListener): () => void {
  if (!started) {
    startMetricsCollector();
  }
  listeners.add(listener);
  // Push immediate snapshot so client hydrates in <5ms
  listener(latestMetrics ?? buildSnapshot(false));
  return () => {
    listeners.delete(listener);
  };
}

process.on('exit', () => {
  stopMetricsCollector();
});
