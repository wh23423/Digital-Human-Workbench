import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { getSystemMetrics } from '../metrics.js';
import {
  getBundledBreezeServerScriptPath,
  getBreezeStatus,
  hasBreezeModelWeights,
} from './breeze-manager.js';

const execFileAsync = promisify(execFile);

export type BreezeDeployMirror = 'auto' | 'hf-mirror' | 'official';

export type BreezeDeployStage =
  | 'idle'
  | 'preflight'
  | 'source'
  | 'venv'
  | 'deps'
  | 'model'
  | 'verify'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface BreezeDeployStepState {
  key: 'preflight' | 'source' | 'venv' | 'deps' | 'model' | 'verify';
  label: string;
  status: 'pending' | 'running' | 'done' | 'skipped' | 'error';
  detail: string;
}

export interface BreezeHardwareCheckItem {
  key: string;
  label: string;
  required: string;
  actual: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface BreezeDeployPreflight {
  checkedAt: string;
  hardware: {
    gpuAvailable: boolean;
    gpuName: string | null;
    vramTotalMb: number | null;
    ramTotalMb: number;
    cpuCores: number;
    diskFreeGb: number | null;
    targetDrive: string;
  };
  tools: {
    pythonFound: boolean;
    pythonCmd: string | null;
    pythonVersion: string | null;
    pythonSupported: boolean;
    gitFound: boolean;
    gitVersion: string | null;
  };
  existing: {
    sourceReady: boolean;
    serverScriptReady: boolean;
    venvReady: boolean;
    modelReady: boolean;
    installed: boolean;
  };
  paths: {
    runtimeRoot: string;
    breezeDir: string;
    breezeVenvDir: string;
    breezePython: string;
    breezeModelDir: string;
    hfHome: string;
  };
  network: {
    githubReachable: boolean;
    hfOfficialReachable: boolean;
    hfMirrorReachable: boolean;
    recommendedMirror: 'hf-mirror' | 'official';
  };
  requirements: {
    minVramGb: number;
    eagerVramGb: number;
    fastPathVramGb: number;
    minRamGb: number;
    minDiskGb: number;
    modelSizeGb: number;
    totalDownloadGb: string;
    pythonRange: string;
    licenseNote: string;
  };
  checks: BreezeHardwareCheckItem[];
  canDeploy: boolean;
  recommendedMode: 'local' | 'cloud';
  warnings: string[];
  blockers: string[];
}

export interface BreezeDeployState {
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled';
  stage: BreezeDeployStage;
  progress: number;
  detail: string;
  mirror: BreezeDeployMirror;
  resolvedHfEndpoint: string | null;
  steps: BreezeDeployStepState[];
  logs: string[];
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

const BREEZE_GIT_URL = 'https://github.com/breezeblue-ai/breeze-tts.git';
const BREEZE_ZIP_URL =
  'https://github.com/breezeblue-ai/breeze-tts/archive/refs/heads/main.zip';
const BREEZE_HF_REPO = 'BreezeBlue/Breeze-TTS-2';
const HF_OFFICIAL_ENDPOINT = 'https://huggingface.co';
const HF_MIRROR_ENDPOINT = 'https://hf-mirror.com';
const PYPI_MIRROR_URL = 'https://pypi.tuna.tsinghua.edu.cn/simple';
const PYTORCH_CUDA_INDEX_URL = 'https://download.pytorch.org/whl/cu128';
const MAX_LOGS = 180;

interface DetectedPython {
  command: string;
  argsPrefix: string[];
  displayCmd: string;
  version: string;
  major: number;
  minor: number;
  supported: boolean;
}

function createInitialSteps(): BreezeDeployStepState[] {
  return [
    { key: 'preflight', label: '环境与下载源检测', status: 'pending', detail: '等待开始' },
    { key: 'source', label: '下载 Breeze TTS 2 源码与服务脚本', status: 'pending', detail: '等待开始' },
    { key: 'venv', label: '创建独立 Python 虚拟环境', status: 'pending', detail: '等待开始' },
    { key: 'deps', label: '安装 PyTorch CUDA 与推理依赖', status: 'pending', detail: '等待开始' },
    { key: 'model', label: '下载 Breeze-TTS-2 模型权重 (~7.2 GB)', status: 'pending', detail: '等待开始' },
    { key: 'verify', label: '校验本地推理环境与权重完整性', status: 'pending', detail: '等待开始' },
  ];
}

let deployState: BreezeDeployState = {
  status: 'idle',
  stage: 'idle',
  progress: 0,
  detail: '尚未开始本地部署',
  mirror: 'auto',
  resolvedHfEndpoint: null,
  steps: createInitialSteps(),
  logs: [],
  startedAt: null,
  updatedAt: null,
  finishedAt: null,
  error: null,
};

let activeChild: ChildProcess | null = null;
let cancelRequested = false;
let activeRunId = 0;

function assertRunActive(runId: number): void {
  if (cancelRequested || runId !== activeRunId) {
    throw new Error('DEPLOY_CANCELLED');
  }
}

function cloneDeployState(): BreezeDeployState {
  return {
    ...deployState,
    steps: deployState.steps.map((s) => ({ ...s })),
    logs: [...deployState.logs],
  };
}

function appendLog(line: string): void {
  const clean = line.replace(/\r/g, '').trim();
  if (!clean) return;
  const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  deployState.logs.push(`[${stamp}] ${clean}`);
  if (deployState.logs.length > MAX_LOGS) {
    deployState.logs.splice(0, deployState.logs.length - MAX_LOGS);
  }
  deployState.updatedAt = new Date().toISOString();
}

function setStep(
  key: BreezeDeployStepState['key'],
  status: BreezeDeployStepState['status'],
  detail: string,
  progress?: number,
): void {
  const step = deployState.steps.find((s) => s.key === key);
  if (step) {
    step.status = status;
    step.detail = detail;
  }
  deployState.stage = key;
  deployState.detail = detail;
  if (typeof progress === 'number') {
    deployState.progress = Math.max(0, Math.min(100, Math.round(progress)));
  }
  deployState.updatedAt = new Date().toISOString();
}

function getDiskFreeGb(targetPath: string): { freeGb: number | null; drive: string } {
  const resolved = path.resolve(targetPath);
  const drive = path.parse(resolved).root || resolved;
  let probeDir = resolved;
  while (!fs.existsSync(probeDir)) {
    const parent = path.dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }
  try {
    const stats = fs.statfsSync(probeDir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(freeBytes) && freeBytes >= 0) {
      return { freeGb: Math.round((freeBytes / 1024 ** 3) * 10) / 10, drive };
    }
  } catch {
    // statfs unavailable
  }
  return { freeGb: null, drive };
}

async function detectPython(): Promise<DetectedPython | null> {
  const candidates: Array<{ command: string; argsPrefix: string[] }> =
    process.platform === 'win32'
      ? [
          { command: 'py', argsPrefix: ['-3.12'] },
          { command: 'py', argsPrefix: ['-3.11'] },
          { command: 'py', argsPrefix: ['-3.10'] },
          { command: 'python', argsPrefix: [] },
          { command: 'python3', argsPrefix: [] },
        ]
      : [
          { command: 'python3.12', argsPrefix: [] },
          { command: 'python3.11', argsPrefix: [] },
          { command: 'python3.10', argsPrefix: [] },
          { command: 'python3', argsPrefix: [] },
          { command: 'python', argsPrefix: [] },
        ];

  let fallbackUnsupported: DetectedPython | null = null;

  for (const cand of candidates) {
    try {
      const { stdout, stderr } = await execFileAsync(
        cand.command,
        [...cand.argsPrefix, '--version'],
        { timeout: 5000, windowsHide: true },
      );
      const out = `${stdout} ${stderr}`.trim();
      const m = out.match(/Python\s+(\d+)\.(\d+)\.(\d+)/i);
      if (!m) continue;
      const major = Number(m[1]);
      const minor = Number(m[2]);
      const version = `${m[1]}.${m[2]}.${m[3]}`;
      const supported = major === 3 && minor >= 10 && minor <= 13;
      const detected: DetectedPython = {
        command: cand.command,
        argsPrefix: cand.argsPrefix,
        displayCmd: [cand.command, ...cand.argsPrefix].join(' '),
        version,
        major,
        minor,
        supported,
      };
      if (supported) return detected;
      if (!fallbackUnsupported) fallbackUnsupported = detected;
    } catch {
      // try next candidate
    }
  }

  return fallbackUnsupported;
}

async function detectGit(): Promise<{ found: boolean; version: string | null }> {
  try {
    const { stdout } = await execFileAsync('git', ['--version'], {
      timeout: 4000,
      windowsHide: true,
    });
    const m = stdout.match(/git version\s+([^\s]+)/i);
    return { found: true, version: m ? m[1] : stdout.trim() };
  } catch {
    return { found: false, version: null };
  }
}

async function probeUrl(url: string, timeoutMs = 4500): Promise<{ ok: boolean; latencyMs: number }> {
  const t0 = Date.now();
  try {
    const resp = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: resp.ok || resp.status === 405, latencyMs: Date.now() - t0 };
  } catch {
    return { ok: false, latencyMs: Date.now() - t0 };
  }
}

export function isBreezeModelComplete(modelDir = config.breezeModelDir): boolean {
  if (!hasBreezeModelWeights(modelDir)) return false;
  const indexFile = path.join(modelDir, 'model.safetensors.index.json');
  if (fs.existsSync(indexFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8')) as {
        weight_map?: Record<string, string>;
      };
      const weightFiles = new Set(Object.values(parsed.weight_map || {}));
      if (weightFiles.size === 0) return false;
      for (const wf of weightFiles) {
        const full = path.join(modelDir, wf);
        if (!fs.existsSync(full) || fs.statSync(full).size < 1024 * 1024) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }
  const singleSafetensors = path.join(modelDir, 'model.safetensors');
  if (fs.existsSync(singleSafetensors)) {
    return fs.statSync(singleSafetensors).size >= 1024 * 1024;
  }
  const singleBin = path.join(modelDir, 'pytorch_model.bin');
  if (fs.existsSync(singleBin)) {
    return fs.statSync(singleBin).size >= 1024 * 1024;
  }
  return false;
}

async function probeGpuQuick(): Promise<{
  gpuAvailable: boolean;
  gpuName: string | null;
  vramTotalMb: number | null;
}> {
  const metrics = await getSystemMetrics();
  if (metrics.gpuProbeDone) {
    return {
      gpuAvailable: metrics.gpuAvailable,
      gpuName: metrics.gpuName,
      vramTotalMb: metrics.vramTotalMb,
    };
  }
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 3000, windowsHide: true },
    );
    const line = stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (line) {
      const [name, totalStr] = line.split(',').map((s) => s.trim());
      const vramTotalMb = Number(totalStr);
      return {
        gpuAvailable: true,
        gpuName: name || 'NVIDIA GPU',
        vramTotalMb: Number.isFinite(vramTotalMb) ? Math.round(vramTotalMb) : null,
      };
    }
  } catch {
    // no nvidia-smi
  }
  return { gpuAvailable: false, gpuName: null, vramTotalMb: null };
}

export async function getBreezeDeployPreflight(): Promise<BreezeDeployPreflight> {
  const [gpu, py, git, breezeStatus, githubProbe, hfOfficialProbe, hfMirrorProbe] =
    await Promise.all([
      probeGpuQuick(),
      detectPython(),
      detectGit(),
      getBreezeStatus(),
      probeUrl('https://github.com/breezeblue-ai/breeze-tts'),
      probeUrl(`${HF_OFFICIAL_ENDPOINT}/api/models/${BREEZE_HF_REPO}`),
      probeUrl(`${HF_MIRROR_ENDPOINT}/api/models/${BREEZE_HF_REPO}`),
    ]);

  const ramTotalMb = Math.round(os.totalmem() / (1024 * 1024));
  const ramTotalGb = Math.round((ramTotalMb / 1024) * 10) / 10;
  const cpuCores = os.cpus().length;
  const { freeGb: diskFreeGb, drive: targetDrive } = getDiskFreeGb(config.runtimeRoot);

  const sourceReady =
    fs.existsSync(path.join(config.breezeDir, 'breeze_infer')) &&
    fs.existsSync(path.join(config.breezeDir, 'models'));
  const serverScriptReady = fs.existsSync(path.join(config.breezeDir, 'workbench_server.py'));
  const venvReady = fs.existsSync(config.breezePython);
  const modelReady = isBreezeModelComplete(config.breezeModelDir);

  const vramGb =
    gpu.vramTotalMb !== null ? Math.round((gpu.vramTotalMb / 1024) * 10) / 10 : null;

  const checks: BreezeHardwareCheckItem[] = [];
  const warnings: string[] = [];
  const blockers: string[] = [];

  // 1. GPU & VRAM
  if (!gpu.gpuAvailable) {
    checks.push({
      key: 'gpu',
      label: 'NVIDIA 独立显卡 & CUDA',
      required: 'NVIDIA CUDA 独显（≥ 12 GB 显存）',
      actual: '未检测到 NVIDIA GPU',
      status: 'warn',
      detail: '无 NVIDIA CUDA 显卡时无法实时推理，强烈建议继续使用默认的 Breeze 云端模式。',
    });
    warnings.push('未检测到 NVIDIA CUDA 独立显卡，本地推理会极慢或失败，强烈建议直接使用默认的 Breeze 云端 API。');
  } else if (vramGb !== null && vramGb < 10) {
    checks.push({
      key: 'gpu',
      label: 'NVIDIA 独立显卡 & 显存',
      required: '≥ 12 GB 显存（实占 ~7.7 GiB）',
      actual: `${gpu.gpuName} (${vramGb} GB 显存)`,
      status: 'warn',
      detail: '当前显存低于 10 GB，加载 7.7 GiB Eager 权重极易显存溢出 (OOM)，建议使用云端模式。',
    });
    warnings.push(`当前显卡 ${gpu.gpuName} 显存仅 ${vramGb} GB，低于官方推荐的 12 GB，运行期间可能触发显存不足 (OOM)。`);
  } else if (vramGb !== null && vramGb < 12) {
    checks.push({
      key: 'gpu',
      label: 'NVIDIA 独立显卡 & 显存',
      required: '≥ 12 GB 显存（实占 ~7.7 GiB）',
      actual: `${gpu.gpuName} (${vramGb} GB 显存)`,
      status: 'warn',
      detail: '显存略低于官方 12 GB 推荐值，运行时请关闭其他占用显存的应用。',
    });
    warnings.push(`当前显存 ${vramGb} GB 接近 7.7 GiB 实占下限，推理时请避免同时开启其他显存大户程序。`);
  } else {
    checks.push({
      key: 'gpu',
      label: 'NVIDIA 独立显卡 & 显存',
      required: '≥ 12 GB 显存（实占 ~7.7 GiB）',
      actual: `${gpu.gpuName || 'NVIDIA GPU'}${vramGb !== null ? ` (${vramGb} GB 显存)` : ''}`,
      status: 'pass',
      detail: '显存容量满足 Breeze TTS 2 Eager 推理要求。',
    });
  }

  // 2. RAM
  if (ramTotalGb < 16) {
    checks.push({
      key: 'ram',
      label: '系统内存 (RAM)',
      required: '≥ 16 GB',
      actual: `${ramTotalGb} GB (${cpuCores} 核 CPU)`,
      status: 'warn',
      detail: '系统内存低于 16 GB，首次加载 7.2 GB 权重可能较慢或触发虚拟内存抖动。',
    });
    warnings.push(`系统内存 ${ramTotalGb} GB 偏紧（建议 ≥ 16 GB）。`);
  } else {
    checks.push({
      key: 'ram',
      label: '系统内存 (RAM)',
      required: '≥ 16 GB',
      actual: `${ramTotalGb} GB (${cpuCores} 核 CPU)`,
      status: 'pass',
      detail: '系统内存充足。',
    });
  }

  // 3. Disk Space
  const effectiveMinDisk = modelReady && venvReady ? 2 : modelReady ? 10 : 20;
  if (diskFreeGb !== null && diskFreeGb < Math.min(12, effectiveMinDisk)) {
    checks.push({
      key: 'disk',
      label: `磁盘可用空间 (${targetDrive})`,
      required: `≥ ${effectiveMinDisk} GB（权重 ~7.2 GB + 虚拟环境 ~8–10 GB）`,
      actual: `仅剩 ${diskFreeGb} GB`,
      status: 'fail',
      detail: `目标路径 ${config.runtimeRoot} 剩余空间不足，请清理磁盘或通过 RUNTIME_ROOT 切换至更大分区。`,
    });
    blockers.push(`目标磁盘 (${targetDrive}) 剩余空间仅 ${diskFreeGb} GB，不足以存放 Breeze 模型权重与 Python CUDA 环境。`);
  } else if (diskFreeGb !== null && diskFreeGb < effectiveMinDisk) {
    checks.push({
      key: 'disk',
      label: `磁盘可用空间 (${targetDrive})`,
      required: `≥ ${effectiveMinDisk} GB`,
      actual: `剩余 ${diskFreeGb} GB`,
      status: 'warn',
      detail: '空间偏紧，建议保留至少 20 GB 富余空间以便下载缓存与解压。',
    });
    warnings.push(`目标磁盘 (${targetDrive}) 剩余 ${diskFreeGb} GB，略低于推荐的 ${effectiveMinDisk} GB。`);
  } else {
    checks.push({
      key: 'disk',
      label: `磁盘可用空间 (${targetDrive})`,
      required: `≥ ${effectiveMinDisk} GB`,
      actual: diskFreeGb !== null ? `剩余 ${diskFreeGb} GB` : '已就绪',
      status: 'pass',
      detail: `将安装到 ${config.runtimeRoot}。`,
    });
  }

  // 4. Python
  if (!py || !py.supported) {
    checks.push({
      key: 'python',
      label: 'Python 运行环境',
      required: 'Python 3.10 – 3.12（支持独立 venv）',
      actual: py ? `检测到 Python ${py.version}（版本不兼容）` : '未检测到 Python',
      status: 'fail',
      detail: '请先安装 Python 3.12（安装时勾选 Add python.exe to PATH）后重试部署。',
    });
    blockers.push(
      py
        ? `当前系统 Python 版本为 ${py.version}，Breeze TTS 2 需要 Python 3.10 – 3.12。`
        : '未在本机检测到 Python 3.10 – 3.12，请先安装 Python 后再点击本地部署。',
    );
  } else {
    checks.push({
      key: 'python',
      label: 'Python 运行环境',
      required: 'Python 3.10 – 3.12',
      actual: `Python ${py.version} (${py.displayCmd})`,
      status: 'pass',
      detail: '将自动创建独立虚拟环境，不会污染系统 Python。',
    });
  }

  // 5. Git (optional because ZIP fallback is built-in)
  checks.push({
    key: 'git',
    label: '源码拉取通道',
    required: 'Git 或 HTTPS ZIP 直下',
    actual: git.found ? `Git ${git.version}（支持增量克隆）` : '未安装 Git（自动启用 HTTPS ZIP 直下）',
    status: 'pass',
    detail: git.found
      ? '优先使用 git clone --depth 1，失败时自动切换 ZIP 直下。'
      : '未安装 Git 也没关系，部署器会自动下载官方源码 ZIP 压缩包并解压。',
  });

  const recommendedMirror: 'hf-mirror' | 'official' =
    hfOfficialProbe.ok && (!hfMirrorProbe.ok || hfOfficialProbe.latencyMs <= hfMirrorProbe.latencyMs + 600)
      ? 'official'
      : hfMirrorProbe.ok
        ? 'hf-mirror'
        : 'hf-mirror';

  const recommendedMode: 'local' | 'cloud' =
    gpu.gpuAvailable && (vramGb === null || vramGb >= 10) ? 'local' : 'cloud';

  return {
    checkedAt: new Date().toISOString(),
    hardware: {
      gpuAvailable: gpu.gpuAvailable,
      gpuName: gpu.gpuName,
      vramTotalMb: gpu.vramTotalMb,
      ramTotalMb,
      cpuCores,
      diskFreeGb,
      targetDrive,
    },
    tools: {
      pythonFound: Boolean(py),
      pythonCmd: py?.displayCmd ?? null,
      pythonVersion: py?.version ?? null,
      pythonSupported: Boolean(py?.supported),
      gitFound: git.found,
      gitVersion: git.version,
    },
    existing: {
      sourceReady,
      serverScriptReady,
      venvReady,
      modelReady,
      installed: breezeStatus.installed && modelReady,
    },
    paths: {
      runtimeRoot: config.runtimeRoot,
      breezeDir: config.breezeDir,
      breezeVenvDir: config.breezeVenvDir,
      breezePython: config.breezePython,
      breezeModelDir: config.breezeModelDir,
      hfHome: config.hfHome,
    },
    network: {
      githubReachable: githubProbe.ok,
      hfOfficialReachable: hfOfficialProbe.ok,
      hfMirrorReachable: hfMirrorProbe.ok,
      recommendedMirror,
    },
    requirements: {
      minVramGb: 12,
      eagerVramGb: 7.7,
      fastPathVramGb: 24,
      minRamGb: 16,
      minDiskGb: 20,
      modelSizeGb: 7.2,
      totalDownloadGb: '约 10–12 GB（模型权重 ~7.2 GB + PyTorch CUDA 运行时 ~3–4 GB）',
      pythonRange: 'Python 3.10 – 3.12',
      licenseNote:
        'Breeze TTS 2 本地开源权重与自部署输出仅限研究与非商用用途；商用请直接使用默认的 Breeze 云端 API（免独显、含商用授权）。',
    },
    checks,
    canDeploy: blockers.length === 0,
    recommendedMode,
    warnings,
    blockers,
  };
}

export function getBreezeDeployState(): BreezeDeployState {
  return cloneDeployState();
}

function killProcessTree(proc: ChildProcess): void {
  if (!proc.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/F', '/T', '/PID', String(proc.pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      try {
        process.kill(-proc.pid, 'SIGTERM');
      } catch {
        proc.kill('SIGTERM');
      }
    }
  } catch {
    // ignore
  }
}

export function cancelBreezeLocalDeploy(): BreezeDeployState {
  if (deployState.status !== 'running') {
    return cloneDeployState();
  }
  cancelRequested = true;
  activeRunId += 1;
  if (activeChild) {
    killProcessTree(activeChild);
    activeChild = null;
  }
  appendLog('用户已取消本地部署任务（已下载文件会保留，下次可断点续传）。');
  deployState.status = 'cancelled';
  deployState.stage = 'cancelled';
  deployState.detail = '部署已取消（支持下次断点续传）';
  deployState.finishedAt = new Date().toISOString();
  deployState.updatedAt = deployState.finishedAt;
  return cloneDeployState();
}

function runStreamingCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    onLine?: (line: string) => void;
    runId?: number;
  } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (cancelRequested || (options.runId !== undefined && options.runId !== activeRunId)) {
      reject(new Error('DEPLOY_CANCELLED'));
      return;
    }

    const proc = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    activeChild = proc;

    let stdoutBuf = '';
    let stderrBuf = '';
    const lastLines: string[] = [];

    const handleChunk = (bufStr: string, isErr: boolean) => {
      const normalized = bufStr.replace(/\r/g, '\n');
      const combined = (isErr ? stderrBuf : stdoutBuf) + normalized;
      const lines = combined.split('\n');
      const remainder = lines.pop() ?? '';
      if (isErr) stderrBuf = remainder;
      else stdoutBuf = remainder;

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        lastLines.push(trimmed);
        if (lastLines.length > 20) lastLines.shift();
        appendLog(trimmed);
        options.onLine?.(trimmed);
      }
    };

    proc.stdout?.setEncoding('utf8');
    proc.stderr?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => handleChunk(chunk, false));
    proc.stderr?.on('data', (chunk: string) => handleChunk(chunk, true));

    proc.on('error', (err) => {
      if (activeChild === proc) activeChild = null;
      reject(err);
    });

    proc.on('close', (code) => {
      if (activeChild === proc) activeChild = null;
      if (stdoutBuf.trim()) appendLog(stdoutBuf.trim());
      if (stderrBuf.trim()) appendLog(stderrBuf.trim());

      if (cancelRequested) {
        reject(new Error('DEPLOY_CANCELLED'));
        return;
      }
      if (code === 0) {
        resolve();
        return;
      }
      const tail = lastLines.slice(-4).join(' | ');
      reject(new Error(`命令退出码 ${code}: ${tail || command}`));
    });
  });
}

async function downloadAndExtractBreezeZip(targetDir: string): Promise<void> {
  const zipPath = path.join(config.tempDir, `breeze-tts-${Date.now()}.zip`);
  const extractDir = path.join(config.tempDir, `breeze-tts-extract-${Date.now()}`);
  fs.mkdirSync(config.tempDir, { recursive: true });

  try {
    appendLog(`正在通过 HTTPS 下载源码压缩包：${BREEZE_ZIP_URL}`);
    const resp = await fetch(BREEZE_ZIP_URL, {
      redirect: 'follow',
      signal: AbortSignal.timeout(120_000),
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`下载源码包失败 (HTTP ${resp.status})`);
    }

    const writeStream = fs.createWriteStream(zipPath);
    await pipeline(
      Readable.fromWeb(resp.body as unknown as import('node:stream/web').ReadableStream),
      writeStream,
    );
    if (cancelRequested) throw new Error('DEPLOY_CANCELLED');

    appendLog('源码压缩包下载完成，正在解压...');
    fs.mkdirSync(extractDir, { recursive: true });
    if (process.platform === 'win32') {
      await runStreamingCommand('powershell', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
      ]);
    } else {
      await runStreamingCommand('unzip', ['-o', zipPath, '-d', extractDir]);
    }

    const entries = fs.readdirSync(extractDir);
    const extractedRoot = entries
      .map((name) => path.join(extractDir, name))
      .find((full) => fs.statSync(full).isDirectory());
    if (!extractedRoot) {
      throw new Error('解压后的 Breeze 源码目录为空');
    }

    fs.mkdirSync(targetDir, { recursive: true });
    fs.cpSync(extractedRoot, targetDir, { recursive: true, force: true });
    appendLog(`源码已解压到 ${targetDir}`);
  } finally {
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

async function checkVenvPackagesReady(requireCuda: boolean): Promise<{
  torchReady: boolean;
  cudaOk: boolean;
  allDepsReady: boolean;
}> {
  if (!fs.existsSync(config.breezePython)) {
    return { torchReady: false, cudaOk: false, allDepsReady: false };
  }
  const script = `
import json
res = {"torch": False, "cuda": False, "deps": True}
try:
    import torch, torchaudio
    res["torch"] = True
    res["cuda"] = bool(torch.cuda.is_available())
except Exception:
    res["deps"] = False
for mod in ("qwen_tts", "transformers", "huggingface_hub", "numpy", "soundfile", "fastapi", "uvicorn"):
    try:
        __import__(mod)
    except Exception:
        res["deps"] = False
print(json.dumps(res))
`;
  try {
    const { stdout } = await execFileAsync(config.breezePython, ['-c', script], {
      timeout: 30_000,
      windowsHide: true,
    });
    const jsonLine = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .reverse()
      .find((l) => l.startsWith('{') && l.endsWith('}'));
    if (!jsonLine) {
      return { torchReady: false, cudaOk: false, allDepsReady: false };
    }
    const parsed = JSON.parse(jsonLine) as {
      torch?: boolean;
      cuda?: boolean;
      deps?: boolean;
    };
    const torchReady = Boolean(parsed.torch) && (!requireCuda || Boolean(parsed.cuda));
    const allDepsReady = torchReady && Boolean(parsed.deps);
    return { torchReady, cudaOk: Boolean(parsed.cuda), allDepsReady };
  } catch {
    return { torchReady: false, cudaOk: false, allDepsReady: false };
  }
}

function buildFilteredRequirements(): string[] {
  const reqFile = path.join(config.breezeDir, 'requirements.txt');
  const baseDeps = [
    'qwen-tts==0.1.1',
    'transformers==4.57.3',
    'huggingface-hub==0.34.0',
    'numpy==2.2.6',
    'soundfile==0.13.1',
    'fastapi==0.115.12',
    'uvicorn==0.34.2',
    'python-multipart==0.0.20',
  ];
  if (!fs.existsSync(reqFile)) return baseDeps;
  const lines = fs
    .readFileSync(reqFile, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const pins: Record<string, string> = {
    'huggingface-hub': 'huggingface-hub==0.34.0',
    numpy: 'numpy==2.2.6',
    soundfile: 'soundfile==0.13.1',
    fastapi: 'fastapi==0.115.12',
    uvicorn: 'uvicorn==0.34.2',
    'python-multipart': 'python-multipart==0.0.20',
  };
  const filtered = lines
    .filter((l) => {
      const pkg = l.split(/[<>=!~;\s]/)[0]?.toLowerCase();
      return pkg && !['torch', 'torchaudio', 'pytest', 'ruff'].includes(pkg);
    })
    .map((l) => {
      const pkg = l.split(/[<>=!~;\s]/)[0]?.toLowerCase() || '';
      return pins[pkg] || l;
    });
  return filtered.length > 0 ? filtered : baseDeps;
}

async function downloadModelWeightsWithEndpoint(endpoint: string): Promise<void> {
  fs.mkdirSync(config.breezeModelDir, { recursive: true });
  fs.mkdirSync(config.hfHome, { recursive: true });

  const pyDownloadScript = `
import os
import sys
from huggingface_hub import snapshot_download

repo_id = sys.argv[1]
local_dir = sys.argv[2]
print(f"[HF] 开始下载 {repo_id} -> {local_dir} (HF_ENDPOINT={os.environ.get('HF_ENDPOINT', 'https://huggingface.co')})", flush=True)
path = snapshot_download(
    repo_id=repo_id,
    local_dir=local_dir,
    resume_download=True,
    max_workers=4,
)
print(f"[HF] 模型权重下载并校验完成: {path}", flush=True)
`;

  await runStreamingCommand(
    config.breezePython,
    ['-c', pyDownloadScript, BREEZE_HF_REPO, config.breezeModelDir],
    {
      cwd: config.breezeDir,
      env: {
        HF_HOME: config.hfHome,
        HF_ENDPOINT: endpoint,
        HF_HUB_ENABLE_HF_TRANSFER: '0',
        PYTHONUNBUFFERED: '1',
      },
      onLine: (line) => {
        const pctMatch = line.match(/(\d{1,3})%\|/);
        if (pctMatch) {
          const pct = Number(pctMatch[1]);
          if (Number.isFinite(pct)) {
            const mapped = 56 + Math.round((pct / 100) * 34);
            deployState.progress = Math.max(deployState.progress, Math.min(90, mapped));
          }
        }
      },
    },
  );
}

async function runDeployPipeline(options: {
  mirror: BreezeDeployMirror;
  forceVerifyModel?: boolean;
  runId: number;
}): Promise<void> {
  const { runId } = options;
  try {
    assertRunActive(runId);
    // Stage 1: Preflight
    setStep('preflight', 'running', '正在检查 Python、磁盘空间与下载源连通性...', 5);
    appendLog(`开始本地部署 Breeze TTS 2，目标运行目录：${config.runtimeRoot}`);

    const preflight = await getBreezeDeployPreflight();
    assertRunActive(runId);
    const py = await detectPython();
    assertRunActive(runId);
    if (!py || !py.supported) {
      throw new Error(
        py
          ? `检测到 Python ${py.version}，需要 Python 3.10–3.12。请先安装 Python 3.12 后重试。`
          : '未在本机检测到 Python 3.10–3.12，请先安装 Python 3.12（勾选 Add to PATH）后重试。',
      );
    }
    if (!preflight.canDeploy) {
      throw new Error(preflight.blockers[0] || '本机环境未通过部署前检查');
    }

    const chosenMirror: 'hf-mirror' | 'official' =
      options.mirror === 'auto' ? preflight.network.recommendedMirror : options.mirror;
    const primaryHfEndpoint =
      chosenMirror === 'hf-mirror' ? HF_MIRROR_ENDPOINT : HF_OFFICIAL_ENDPOINT;
    const fallbackHfEndpoint =
      chosenMirror === 'hf-mirror' ? HF_OFFICIAL_ENDPOINT : HF_MIRROR_ENDPOINT;
    deployState.resolvedHfEndpoint = primaryHfEndpoint;

    appendLog(
      `环境检测通过：Python ${py.version} (${py.displayCmd}) · 下载源=${primaryHfEndpoint} · GPU=${preflight.hardware.gpuName || '无独显'}`,
    );
    setStep('preflight', 'done', `Python ${py.version} 就绪 · 下载源 ${primaryHfEndpoint}`, 12);

    // Stage 2: Source Code & workbench_server.py
    assertRunActive(runId);
    setStep('source', 'running', '正在准备 Breeze TTS 2 推理源码与本地服务脚本...', 16);
    const inferDir = path.join(config.breezeDir, 'breeze_infer');
    const modelsDir = path.join(config.breezeDir, 'models');
    const hasSource =
      fs.existsSync(inferDir) &&
      fs.existsSync(modelsDir) &&
      fs.readdirSync(inferDir).length > 0 &&
      fs.readdirSync(modelsDir).length > 0;

    if (hasSource) {
      appendLog(`检测到已有 Breeze 源码目录 (${config.breezeDir})，跳过克隆。`);
    } else {
      fs.mkdirSync(path.dirname(config.breezeDir), { recursive: true });
      let cloned = false;
      if (preflight.tools.gitFound) {
        try {
          const resolvedBreeze = path.resolve(config.breezeDir);
          const resolvedRuntime = path.resolve(config.runtimeRoot);
          if (
            fs.existsSync(resolvedBreeze) &&
            resolvedBreeze.startsWith(resolvedRuntime + path.sep)
          ) {
            fs.rmSync(resolvedBreeze, { recursive: true, force: true });
          }
          appendLog(`正在克隆官方仓库：${BREEZE_GIT_URL}`);
          await runStreamingCommand(
            'git',
            ['clone', '--depth', '1', '--progress', BREEZE_GIT_URL, config.breezeDir],
            { runId },
          );
          cloned = true;
        } catch (gitErr) {
          assertRunActive(runId);
          appendLog(
            `git clone 失败 (${gitErr instanceof Error ? gitErr.message : String(gitErr)})，自动切换 HTTPS ZIP 直下...`,
          );
        }
      }
      if (!cloned) {
        assertRunActive(runId);
        await downloadAndExtractBreezeZip(config.breezeDir);
      }
    }

    const bundledServer = getBundledBreezeServerScriptPath();
    if (!fs.existsSync(bundledServer)) {
      throw new Error(`内置本地推理服务脚本缺失：${bundledServer}`);
    }
    const targetServer = path.join(config.breezeDir, 'workbench_server.py');
    fs.copyFileSync(bundledServer, targetServer);
    appendLog(`已同步本地推理服务脚本 -> ${targetServer}`);
    setStep(
      'source',
      hasSource ? 'skipped' : 'done',
      hasSource ? '源码已就绪，已同步最新版 workbench_server.py' : 'Breeze 源码与服务脚本已就绪',
      26,
    );

    // Stage 3: Python Virtual Environment
    setStep('venv', 'running', `正在检查/创建虚拟环境 (${config.breezeVenvDir})...`, 30);
    let venvAlreadyValid = false;
    if (fs.existsSync(config.breezePython)) {
      try {
        const { stdout } = await execFileAsync(config.breezePython, ['--version'], {
          timeout: 8000,
          windowsHide: true,
        });
        venvAlreadyValid = /Python\s+3\./i.test(stdout);
      } catch {
        venvAlreadyValid = false;
      }
    }

    if (venvAlreadyValid) {
      appendLog(`检测到已存在的 Python 虚拟环境：${config.breezePython}`);
      setStep('venv', 'skipped', '复用已有独立 Python 虚拟环境', 36);
    } else {
      fs.mkdirSync(path.dirname(config.breezeVenvDir), { recursive: true });
      appendLog(`正在执行 ${py.displayCmd} -m venv "${config.breezeVenvDir}"`);
      await runStreamingCommand(py.command, [...py.argsPrefix, '-m', 'venv', config.breezeVenvDir]);
      if (!fs.existsSync(config.breezePython)) {
        throw new Error(`虚拟环境创建完成，但未找到 ${config.breezePython}`);
      }
      setStep('venv', 'done', `独立虚拟环境已创建 (${config.breezeVenvDir})`, 38);
    }

    // Stage 4: PyTorch CUDA + Dependencies
    setStep('deps', 'running', '正在检查 PyTorch CUDA 与 Breeze 推理依赖...', 40);
    fs.mkdirSync(config.pipCacheDir, { recursive: true });
    const pipEnv: NodeJS.ProcessEnv = {
      PIP_CACHE_DIR: config.pipCacheDir,
      PIP_DISABLE_PIP_VERSION_CHECK: '1',
      PYTHONUNBUFFERED: '1',
    };

    const pkgCheck = await checkVenvPackagesReady(preflight.hardware.gpuAvailable);
    if (pkgCheck.allDepsReady) {
      appendLog('检测到 PyTorch CUDA 与全部 Breeze 推理依赖已安装，跳过 pip 下载。');
      setStep('deps', 'skipped', 'PyTorch 与推理依赖已安装就绪', 55);
    } else {
      if (!pkgCheck.torchReady) {
        const torchArgs = [
          '-m',
          'pip',
          'install',
          '--progress-bar',
          'off',
          'torch==2.9.1',
          'torchaudio==2.9.1',
        ];
        if (preflight.hardware.gpuAvailable) {
          torchArgs.push('--index-url', PYTORCH_CUDA_INDEX_URL);
          setStep('deps', 'running', '正在下载安装 PyTorch 2.9.1 (CUDA 12.8)...', 44);
          appendLog(`正在安装 PyTorch CUDA 12.8 (${PYTORCH_CUDA_INDEX_URL})...`);
        } else {
          setStep('deps', 'running', '正在下载安装 PyTorch 2.9.1...', 44);
          appendLog('未检测到 NVIDIA GPU，正在安装标准 PyTorch 2.9.1...');
        }
        await runStreamingCommand(config.breezePython, torchArgs, {
          cwd: config.breezeDir,
          env: pipEnv,
        });
      }

      const extraDeps = buildFilteredRequirements();
      setStep('deps', 'running', '正在安装 qwen-tts、transformers、huggingface-hub 等推理依赖...', 50);
      const basePipArgs = ['-m', 'pip', 'install', '--progress-bar', 'off', ...extraDeps];

      if (chosenMirror === 'hf-mirror') {
        try {
          appendLog(`优先使用清华 PyPI 镜像安装依赖：${extraDeps.join(', ')}`);
          await runStreamingCommand(
            config.breezePython,
            [...basePipArgs, '-i', PYPI_MIRROR_URL],
            { cwd: config.breezeDir, env: pipEnv, runId },
          );
        } catch (mirrorErr) {
          assertRunActive(runId);
          appendLog('清华 PyPI 镜像安装受阻，自动切换官方 PyPI 重试...');
          await runStreamingCommand(config.breezePython, basePipArgs, {
            cwd: config.breezeDir,
            env: pipEnv,
            runId,
          });
        }
      } else {
        appendLog(`正在从官方 PyPI 安装依赖：${extraDeps.join(', ')}`);
        await runStreamingCommand(config.breezePython, basePipArgs, {
          cwd: config.breezeDir,
          env: pipEnv,
          runId,
        });
      }
      setStep('deps', 'done', 'PyTorch CUDA 与全部推理依赖安装完成', 56);
    }

    // Stage 5: Model Weights Download (~7.2 GB, resumable, auto mirror fallback)
    const alreadyComplete = !options.forceVerifyModel && isBreezeModelComplete(config.breezeModelDir);
    if (alreadyComplete) {
      appendLog(`检测到完整 Breeze-TTS-2 权重文件 (${config.breezeModelDir})，跳过重复下载。`);
      setStep('model', 'skipped', '本地模型权重已完整就绪 (~7.2 GB)', 90);
    } else {
      setStep(
        'model',
        'running',
        `正在下载 Breeze-TTS-2 模型权重 (~7.2 GB，支持断点续传 · ${primaryHfEndpoint})...`,
        58,
      );
      try {
        await downloadModelWeightsWithEndpoint(primaryHfEndpoint);
      } catch (primaryErr) {
        if (cancelRequested) throw primaryErr;
        appendLog(
          `主下载源 ${primaryHfEndpoint} 下载中断 (${primaryErr instanceof Error ? primaryErr.message : String(primaryErr)})，自动切换备用源 ${fallbackHfEndpoint} 断点续传...`,
        );
        deployState.resolvedHfEndpoint = fallbackHfEndpoint;
        setStep(
          'model',
          'running',
          `正在从备用源 ${fallbackHfEndpoint} 断点续传模型权重...`,
          Math.max(deployState.progress, 62),
        );
        await downloadModelWeightsWithEndpoint(fallbackHfEndpoint);
      }
      if (!isBreezeModelComplete(config.breezeModelDir)) {
        throw new Error(`模型权重下载后校验未通过，请检查目录：${config.breezeModelDir}`);
      }
      setStep('model', 'done', `Breeze-TTS-2 权重已下载至 ${config.breezeModelDir}`, 90);
    }

    // Stage 6: Verification
    setStep('verify', 'running', '正在校验本地 Breeze 推理服务与 CUDA 显卡状态...', 94);
    const verifyPy = `
import json, py_compile, sys
py_compile.compile(sys.argv[1], doraise=True)
import torch, soundfile, fastapi, uvicorn
from breeze_infer.api import resolve_model_dir
from models.fast_streaming import FastBreezeStreamingRuntime
model_dir = resolve_model_dir(sys.argv[2])
info = {
    "torch": torch.__version__,
    "cudaAvailable": bool(torch.cuda.is_available()),
    "gpuName": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
    "modelDir": str(model_dir),
}
print("VERIFY_OK " + json.dumps(info, ensure_ascii=False), flush=True)
`;
    await runStreamingCommand(
      config.breezePython,
      ['-c', verifyPy, targetServer, config.breezeModelDir],
      {
        cwd: config.breezeDir,
        env: { HF_HOME: config.hfHome, PYTHONUNBUFFERED: '1' },
      },
    );

    assertRunActive(runId);
    setStep('verify', 'done', '本地 Breeze TTS 2 推理链路校验通过', 100);
    deployState.status = 'completed';
    deployState.stage = 'completed';
    deployState.progress = 100;
    deployState.detail = 'Breeze TTS 2 本地部署完成，现在可以预热 GPU 或切换到「本机 GPU 工作台」使用！';
    deployState.finishedAt = new Date().toISOString();
    deployState.updatedAt = deployState.finishedAt;
    appendLog('全部步骤已完成！可点击「立即预热 GPU」加载模型到显存。');
  } catch (err) {
    if (
      cancelRequested ||
      runId !== activeRunId ||
      (err instanceof Error && err.message === 'DEPLOY_CANCELLED')
    ) {
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const currentStep = deployState.steps.find((s) => s.status === 'running');
    if (currentStep) {
      currentStep.status = 'error';
      currentStep.detail = msg;
    }
    deployState.status = 'failed';
    deployState.stage = 'failed';
    deployState.error = msg;
    deployState.detail = `部署失败：${msg}`;
    deployState.finishedAt = new Date().toISOString();
    deployState.updatedAt = deployState.finishedAt;
    appendLog(`ERROR: ${msg}`);
  }
}

export function startBreezeLocalDeploy(options?: {
  mirror?: BreezeDeployMirror;
  forceVerifyModel?: boolean;
}): BreezeDeployState {
  if (deployState.status === 'running') {
    return cloneDeployState();
  }

  const mirror: BreezeDeployMirror = options?.mirror || 'auto';
  cancelRequested = false;
  const runId = ++activeRunId;
  const now = new Date().toISOString();
  deployState = {
    status: 'running',
    stage: 'preflight',
    progress: 2,
    detail: '正在初始化本地部署任务...',
    mirror,
    resolvedHfEndpoint: null,
    steps: createInitialSteps(),
    logs: [],
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    error: null,
  };

  void runDeployPipeline({
    mirror,
    forceVerifyModel: Boolean(options?.forceVerifyModel),
    runId,
  });

  return cloneDeployState();
}
