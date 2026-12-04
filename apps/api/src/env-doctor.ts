import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { db } from './db.js';
import { isBreezeModelComplete } from './providers/breeze-deployer.js';
import {
  REQUIRED_DSP_PACKAGES,
  detectBestPython,
  probePythonVersionOnly,
} from './python-runtime.js';
import { isWorkerOnline } from './routes/internal.js';
import { loadOrCreateLocalSecrets } from './security.js';

const execFileAsync = promisify(execFile);

export type EnvCheckStatus = 'pass' | 'warn' | 'fail';
export type EnvRepairAction =
  | 'all'
  | 'runtime-dirs'
  | 'secrets'
  | 'ffmpeg'
  | 'chromium'
  | 'python-dsp';

export interface EnvCheckItem {
  key: string;
  label: string;
  status: EnvCheckStatus;
  current: string;
  required: string;
  detail: string;
  repairable: boolean;
  repairAction?: Exclude<EnvRepairAction, 'all'>;
}

export interface EnvDoctorReport {
  overall: EnvCheckStatus;
  passCount: number;
  warnCount: number;
  failCount: number;
  checkedAt: string;
  appVersion: string;
  platform: string;
  runtimeRoot: string;
  dataDir: string;
  items: EnvCheckItem[];
}

export interface EnvRepairResult {
  ok: boolean;
  action: EnvRepairAction;
  logs: string[];
  report: EnvDoctorReport;
}

function getAppVersion(): string {
  try {
    const pkgPath = path.join(config.repoRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (parsed.version) return parsed.version;
    }
  } catch {
    // ignore
  }
  return '1.0.5';
}

function parseSemver(v: string): [number, number, number] {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function findBinary(tool: 'ffmpeg' | 'ffprobe'): string | null {
  const exeName = process.platform === 'win32' ? `${tool}.exe` : tool;
  const envKey = tool === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
  const candidates = [
    process.env[envKey]?.trim() || '',
    path.join(config.repoRoot, 'runtime-ffmpeg', exeName),
    path.join(config.runtimeRoot, 'ffmpeg', exeName),
    path.join(os.homedir(), '.local', 'bin', exeName),
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

async function probeBinaryVersion(
  binOrTool: string,
): Promise<{ ok: boolean; version: string }> {
  try {
    const { stdout } = await execFileAsync(binOrTool, ['-version'], {
      timeout: 5000,
    });
    const firstLine = (stdout || '').split(/\r?\n/)[0]?.trim() || 'available';
    const shortVer = firstLine.match(/version\s+([^\s]+)/i)?.[1] || firstLine.slice(0, 48);
    return { ok: true, version: shortVer };
  } catch {
    return { ok: false, version: '未检测到' };
  }
}

function findChromiumInDir(dir: string, depth = 0): string | null {
  if (depth > 4 || !fs.existsSync(dir)) return null;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        if (
          lower === 'chrome.exe' ||
          lower === 'chrome-headless-shell.exe' ||
          lower === 'chrome' ||
          lower === 'chrome-headless-shell'
        ) {
          return full;
        }
      } else if (ent.isDirectory()) {
        const found = findChromiumInDir(full, depth + 1);
        if (found) return found;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function checkFreeDiskGb(targetDir: string): number | null {
  try {
    const st = fs.statfsSync(targetDir);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(freeBytes)) {
      return Math.round((freeBytes / (1024 * 1024 * 1024)) * 10) / 10;
    }
  } catch {
    // statfsSync may fail on some paths
  }
  return null;
}

export async function runEnvDoctorCheck(): Promise<EnvDoctorReport> {
  const items: EnvCheckItem[] = [];

  // 1. Node.js Runtime
  const [maj, min] = parseSemver(process.version);
  const nodeOk = maj > 22 || (maj === 22 && min >= 5);
  items.push({
    key: 'node_runtime',
    label: 'Node.js 运行时',
    status: nodeOk ? 'pass' : 'fail',
    current: process.version,
    required: '≥ v22.5.0（内置 node:sqlite）',
    detail: nodeOk
      ? `当前运行路径：${process.execPath}`
      : '当前 Node 版本低于 22.5，缺少内置 SQLite 支持，建议使用便携版或升级 Node.js。',
    repairable: false,
  });

  // 2. Runtime Directories & Disk Space
  const requiredDirs = [
    config.runtimeRoot,
    config.storageDir,
    config.dataDir,
    config.tempDir,
    config.bundlesDir,
    config.browsersDir,
    config.logsDir,
  ];
  const brokenDirs: string[] = [];
  for (const d of requiredDirs) {
    try {
      if (!fs.existsSync(d)) {
        brokenDirs.push(d);
      } else {
        fs.accessSync(d, fs.constants.R_OK | fs.constants.W_OK);
      }
    } catch {
      brokenDirs.push(d);
    }
  }
  const freeGb = checkFreeDiskGb(
    fs.existsSync(config.runtimeRoot) ? config.runtimeRoot : config.repoRoot,
  );
  const dirStatus: EnvCheckStatus =
    brokenDirs.length > 0 ? 'fail' : freeGb !== null && freeGb < 2 ? 'warn' : 'pass';
  items.push({
    key: 'runtime_dirs',
    label: '运行目录与磁盘空间',
    status: dirStatus,
    current:
      brokenDirs.length > 0
        ? `${brokenDirs.length} 个目录缺失/不可写`
        : freeGb !== null
          ? `全部可写 · 可用 ${freeGb} GB`
          : '全部可写',
    required: '7 个运行目录可读写 · 建议 ≥ 2 GB 空闲',
    detail:
      brokenDirs.length > 0
        ? `异常目录：${brokenDirs.join('；')}（点击修复将自动重建并清理残留临时文件）`
        : `运行根目录：${config.runtimeRoot}`,
    repairable: true,
    repairAction: 'runtime-dirs',
  });

  // 3. SQLite Database
  let dbOk = false;
  let dbDetail = '';
  try {
    const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    dbOk = Boolean(row);
    dbDetail = `workbench.db 连接正常（journal_mode=${row?.journal_mode || 'unknown'}）`;
  } catch (err) {
    dbDetail = err instanceof Error ? err.message : String(err);
  }
  items.push({
    key: 'sqlite_db',
    label: '本地数据库 (SQLite)',
    status: dbOk ? 'pass' : 'fail',
    current: dbOk ? '正常 (WAL)' : '异常',
    required: 'SQLite WAL 可读写',
    detail: dbDetail,
    repairable: false,
  });

  // 4. FFmpeg & FFprobe
  const ffmpegPath = findBinary('ffmpeg') || 'ffmpeg';
  const ffprobePath = findBinary('ffprobe') || 'ffprobe';
  const [ffmpegProbe, ffprobeProbe] = await Promise.all([
    probeBinaryVersion(ffmpegPath),
    probeBinaryVersion(ffprobePath),
  ]);
  const mediaOk = ffmpegProbe.ok && ffprobeProbe.ok;
  items.push({
    key: 'ffmpeg_tools',
    label: 'FFmpeg / FFprobe 音视频引擎',
    status: mediaOk ? 'pass' : 'fail',
    current: mediaOk ? `已就绪 (${ffmpegProbe.version})` : '缺失或不可执行',
    required: 'ffmpeg & ffprobe 可用',
    detail: mediaOk
      ? `路径：${ffmpegPath}`
      : '缺少 FFmpeg/FFprobe 将导致音视频解析、口播合成与混剪导出失败；点击「安装 / 修复」可自动安装到运行目录。',
    repairable: !mediaOk,
    repairAction: 'ffmpeg',
  });

  // 5. Local Security Secrets
  const secretsPath = path.join(config.dataDir, '.secrets.json');
  const secretsExist = fs.existsSync(secretsPath);
  const weakToken =
    config.workerToken === 'local-dev-worker-token' ||
    config.storageSigningSecret === 'local-dev-storage-signing-secret';
  const secStatus: EnvCheckStatus =
    secretsExist && !weakToken ? 'pass' : 'warn';
  items.push({
    key: 'local_security',
    label: '本地鉴权与加密密钥',
    status: secStatus,
    current:
      secStatus === 'pass'
        ? config.disableLocalAuth
          ? '密钥就绪（调试模式已关闭鉴权）'
          : '已启用本地令牌 + AES-256-GCM 加密'
        : '密钥文件缺失或需轮换',
    required: '.secrets.json 随机密钥 + 本地令牌保护',
    detail: secretsExist
      ? `密钥文件：${secretsPath}`
      : '点击修复将立即生成高强度随机密钥并持久化到本地数据目录。',
    repairable: secStatus !== 'pass',
    repairAction: 'secrets',
  });

  // 6. Remotion Chromium & Render Worker
  const chromiumExe = findChromiumInDir(config.browsersDir);
  const workerUp = isWorkerOnline();
  const hasWorkerScript = fs.existsSync(
    path.join(config.repoRoot, 'apps/render-worker/dist/setup-browser.js'),
  );
  const renderStatus: EnvCheckStatus = chromiumExe
    ? 'pass'
    : workerUp
      ? 'pass'
      : 'warn';
  items.push({
    key: 'render_chromium',
    label: '本地 9:16 渲染浏览器 (Chromium)',
    status: renderStatus,
    current: chromiumExe
      ? `已安装${workerUp ? ' · Worker 在线' : ''}`
      : workerUp
        ? 'Worker 在线'
        : '未安装（云端直出不受影响）',
    required: '可选 · 仅本地 Remotion 多轨导出需要',
    detail: chromiumExe
      ? `Chromium 路径：${chromiumExe}`
      : hasWorkerScript
        ? '未检测到渲染用 Chromium，点击「安装 / 修复」可一键下载到运行目录。'
        : '当前为轻量便携运行模式（直接使用云端数字人导出）；如需本地多轨渲染，请安装完整开发版。',
    repairable: !chromiumExe && hasWorkerScript,
    repairAction: 'chromium',
  });

  // 7. Local Breeze TTS 2 Model & Virtual Environment
  const breezeSrcReady = fs.existsSync(config.breezeDir);
  const breezePyExists = fs.existsSync(config.breezePython);
  const breezeModelReady = isBreezeModelComplete(config.breezeModelDir);
  const breezeAllReady = breezeSrcReady && breezePyExists && breezeModelReady;
  const breezePyProbe = breezePyExists
    ? await probePythonVersionOnly(config.breezePython)
    : { ok: false, version: '' };
  items.push({
    key: 'breeze_local_model',
    label: 'Breeze TTS 2 本地模型与虚拟环境（可选）',
    status: breezeAllReady ? 'pass' : 'warn',
    current: breezeAllReady
      ? `已就绪${breezePyProbe.ok ? ` (${breezePyProbe.version})` : ''}`
      : breezeSrcReady || breezeModelReady || breezePyExists
        ? `部分就绪（源码:${breezeSrcReady ? '有' : '缺'} / 虚拟环境:${breezePyExists ? '有' : '缺'} / 权重:${breezeModelReady ? '完整' : '缺'}）`
        : '未部署（云端 Breeze 语音不受影响）',
    required: '可选 · 仅本机 NVIDIA GPU 离线合成需要',
    detail: breezeAllReady
      ? `模型路径：${config.breezeModelDir} · Python：${config.breezePython}`
      : `检测目录：${config.breezeModelDir}（如需本机推理，可在步骤 2「本机 GPU 工作台」一键部署或重新扫描本地模型）。`,
    repairable: false,
  });

  // 8. Optional Python / Kaikou DSP audio refinement (K-04)
  const pyInfo = await detectBestPython({
    breezePython: config.breezePython,
    preferDspReady: true,
  });
  const pyReady = Boolean(pyInfo && pyInfo.supported && pyInfo.dspReady);
  const pySourceTag =
    pyInfo?.source === 'breeze-venv'
      ? ' (Breeze 虚拟环境)'
      : pyInfo?.source === 'env'
        ? ' (PYTHON_BIN)'
        : '';
  items.push({
    key: 'python_kaikou_dsp',
    label: 'Python 音质精修环境（可选）',
    status: pyReady ? 'pass' : 'warn',
    current: !pyInfo
      ? '未检测到 Python'
      : pyReady
        ? `Python ${pyInfo.version}${pySourceTag} · DSP 依赖齐备`
        : !pyInfo.supported
          ? `检测到 Python ${pyInfo.version}（建议 3.10–3.12）`
          : `Python ${pyInfo.version}${pySourceTag} · 缺少 ${pyInfo.missingDspPackages.join(' / ')}`,
    required: `可选 · 参考音频降噪精修需要（${REQUIRED_DSP_PACKAGES.join(' / ')}）`,
    detail: !pyInfo
      ? '未安装 Python 不影响云端语音合成、克隆与视频生成（也可直接跳过精修使用现成参考音频）；点击「安装 / 修复」可尝试通过 winget 安装 Python 3.12 及依赖。'
      : pyReady
        ? `解释器路径：${pyInfo.executable}（已就绪：${REQUIRED_DSP_PACKAGES.join('、')}${pyInfo.wpeSupported ? '、nara_wpe' : ''}）`
        : `解释器路径：${pyInfo.executable}；点击「安装 / 修复」将自动安装缺失依赖（${pyInfo.missingDspPackages.join(' ')}）。`,
    repairable: !pyReady && (Boolean(pyInfo) || process.platform === 'win32'),
    repairAction: 'python-dsp',
  });

  const passCount = items.filter((i) => i.status === 'pass').length;
  const warnCount = items.filter((i) => i.status === 'warn').length;
  const failCount = items.filter((i) => i.status === 'fail').length;
  const overall: EnvCheckStatus =
    failCount > 0 ? 'fail' : warnCount > 0 ? 'warn' : 'pass';

  return {
    overall,
    passCount,
    warnCount,
    failCount,
    checkedAt: new Date().toISOString(),
    appVersion: getAppVersion(),
    platform: `${process.platform}-${process.arch}`,
    runtimeRoot: config.runtimeRoot,
    dataDir: config.dataDir,
    items,
  };
}

async function repairRuntimeDirs(logs: string[]): Promise<void> {
  const dirs = [
    config.runtimeRoot,
    config.storageDir,
    config.dataDir,
    config.tempDir,
    config.bundlesDir,
    config.browsersDir,
    config.logsDir,
  ];
  for (const d of dirs) {
    fs.mkdirSync(d, { recursive: true });
    fs.accessSync(d, fs.constants.R_OK | fs.constants.W_OK);
  }
  logs.push(`[runtime-dirs] 已核验并确保 ${dirs.length} 个运行目录可读写`);

  // Clean stale .part files older than 1 hour in storageDir
  let cleaned = 0;
  const cutoff = Date.now() - 3600_000;
  const walkClean = (dir: string, depth = 0) => {
    if (depth > 4 || !fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkClean(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.part')) {
        try {
          if (fs.statSync(full).mtimeMs < cutoff) {
            fs.rmSync(full, { force: true });
            cleaned += 1;
          }
        } catch {
          // ignore
        }
      }
    }
  };
  walkClean(config.storageDir);
  if (cleaned > 0) {
    logs.push(`[runtime-dirs] 已清理 ${cleaned} 个过期临时上传分片 (.part)`);
  }
}

async function repairSecrets(logs: string[]): Promise<void> {
  loadOrCreateLocalSecrets(config.dataDir);
  logs.push(`[secrets] 已确认本地随机密钥文件就绪：${path.join(config.dataDir, '.secrets.json')}`);
}

async function repairFfmpeg(logs: string[]): Promise<void> {
  const existingFfmpeg = findBinary('ffmpeg');
  const existingFfprobe = findBinary('ffprobe');
  if (existingFfmpeg && existingFfprobe) {
    const check = await probeBinaryVersion(existingFfmpeg);
    if (check.ok) {
      logs.push(`[ffmpeg] 检测到已安装的 FFmpeg (${check.version})：${existingFfmpeg}`);
      return;
    }
  }

  if (process.platform !== 'win32') {
    logs.push('[ffmpeg] 当前非 Windows 平台，请使用系统包管理器安装 ffmpeg（例如 apt install ffmpeg / brew install ffmpeg）。');
    return;
  }

  // Try winget first on Windows 10/11
  logs.push('[ffmpeg] 未检测到 FFmpeg，正在尝试通过 winget 自动安装 Gyan.FFmpeg...');
  try {
    await execFileAsync(
      'winget',
      [
        'install',
        '--id',
        'Gyan.FFmpeg',
        '-e',
        '--accept-source-agreements',
        '--accept-package-agreements',
        '--silent',
      ],
      { timeout: 180_000 },
    );
    logs.push('[ffmpeg] winget 安装完成，正在刷新环境变量...');
  } catch (err) {
    logs.push(
      `[ffmpeg] winget 安装未成功（${err instanceof Error ? err.message : String(err)}），正在回退下载便携版 FFmpeg...`,
    );
    const targetDir = path.join(config.runtimeRoot, 'ffmpeg');
    fs.mkdirSync(targetDir, { recursive: true });
    const zipPath = path.join(config.tempDir, `ffmpeg-portable-${Date.now()}.zip`);
    const extractDir = path.join(config.tempDir, `ffmpeg-extract-${Date.now()}`);
    const url =
      'https://github.com/GyanD/codexffmpeg/releases/download/7.1.1/ffmpeg-7.1.1-full_build.zip';
    const expectedSha256 = 'd760e1b3574402ed18b4865851f87d87e73965a982e6453212df8621fed1c508';
    const resp = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!resp.ok) {
      throw new Error(`下载 FFmpeg 便携包失败：HTTP ${resp.status}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex');
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `FFmpeg 安装包校验失败（SHA-256 不匹配，期望 ${expectedSha256}，实际 ${actualSha256}），已拒绝安装。`,
      );
    }
    fs.writeFileSync(zipPath, buf);
    fs.mkdirSync(extractDir, { recursive: true });
    await execFileAsync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -Path $env:DHW_ZIP -DestinationPath $env:DHW_OUT -Force`,
      ],
      {
        timeout: 120_000,
        env: { ...process.env, DHW_ZIP: zipPath, DHW_OUT: extractDir },
      },
    );
    const findExe = (dir: string, name: string, depth = 0): string | null => {
      if (depth > 4) return null;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isFile() && ent.name.toLowerCase() === name) return full;
        if (ent.isDirectory()) {
          const hit = findExe(full, name, depth + 1);
          if (hit) return hit;
        }
      }
      return null;
    };
    const ff = findExe(extractDir, 'ffmpeg.exe');
    const fp = findExe(extractDir, 'ffprobe.exe');
    if (!ff || !fp) {
      throw new Error('便携包解压完成但未找到 ffmpeg.exe / ffprobe.exe');
    }
    fs.copyFileSync(ff, path.join(targetDir, 'ffmpeg.exe'));
    fs.copyFileSync(fp, path.join(targetDir, 'ffprobe.exe'));
    process.env.FFMPEG_PATH = path.join(targetDir, 'ffmpeg.exe');
    process.env.FFPROBE_PATH = path.join(targetDir, 'ffprobe.exe');
    process.env.PATH = `${targetDir};${process.env.PATH || ''}`;
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    logs.push(`[ffmpeg] 便携版 FFmpeg 已安装至：${targetDir}`);
  }
}

async function repairChromium(logs: string[]): Promise<void> {
  const existing = findChromiumInDir(config.browsersDir);
  if (existing) {
    logs.push(`[chromium] 已存在渲染浏览器：${existing}`);
    return;
  }
  const setupScript = path.join(
    config.repoRoot,
    'apps/render-worker/dist/setup-browser.js',
  );
  if (!fs.existsSync(setupScript)) {
    logs.push('[chromium] 当前便携版未包含本地 render-worker 模块，跳过 Chromium 下载。');
    return;
  }
  logs.push(`[chromium] 正在下载 Remotion 渲染浏览器至 ${config.browsersDir}...`);
  const { stdout, stderr } = await execFileAsync(process.execPath, [setupScript], {
    cwd: config.repoRoot,
    timeout: 300_000,
    env: {
      ...process.env,
      RUNTIME_ROOT: config.runtimeRoot,
      BROWSERS_DIR: config.browsersDir,
    },
  });
  if (stdout?.trim()) logs.push(stdout.trim());
  if (stderr?.trim()) logs.push(stderr.trim());
  logs.push('[chromium] 渲染浏览器安装完成');
}

async function repairPythonDsp(logs: string[], allowInstallPython: boolean): Promise<void> {
  let pyInfo = await detectBestPython({
    breezePython: config.breezePython,
    preferDspReady: true,
  });

  if (pyInfo && pyInfo.supported && pyInfo.dspReady) {
    logs.push(`[python-dsp] Python ${pyInfo.version} 及全部 DSP 依赖已就绪：${pyInfo.executable}`);
    return;
  }

  if (!pyInfo) {
    if (!allowInstallPython) {
      logs.push(
        '[python-dsp] 未检测到 Python（可选组件，不影响云端功能）；如需本地音质精修请单独点击该项「安装 / 修复」或手动安装 Python 3.12。',
      );
      return;
    }
    if (process.platform !== 'win32') {
      logs.push('[python-dsp] 请先通过系统包管理器安装 Python 3.10–3.12 后重试。');
      return;
    }
    logs.push('[python-dsp] 未检测到 Python，正在尝试通过 winget 安装 Python 3.12...');
    try {
      await execFileAsync(
        'winget',
        [
          'install',
          '--id',
          'Python.Python.3.12',
          '-e',
          '--accept-source-agreements',
          '--accept-package-agreements',
          '--silent',
        ],
        { timeout: 240_000, windowsHide: true },
      );
      logs.push('[python-dsp] winget 安装 Python 3.12 完成，正在重新检测...');
      pyInfo = await detectBestPython({
        breezePython: config.breezePython,
        preferDspReady: true,
      });
    } catch (err) {
      logs.push(
        `[python-dsp] winget 自动安装未成功（${err instanceof Error ? err.message : String(err)}），请从 https://www.python.org/downloads/ 手动安装 Python 3.12（勾选 Add python.exe to PATH）。`,
      );
      return;
    }
  }

  if (!pyInfo) {
    logs.push('[python-dsp] 仍未检测到 Python 可执行文件，如刚完成安装请重启工作台后再试。');
    return;
  }

  const missing = pyInfo.missingDspPackages;
  if (missing.length === 0) {
    logs.push(`[python-dsp] Python ${pyInfo.version} 所需依赖已全部就绪。`);
    return;
  }

  logs.push(
    `[python-dsp] 正在为 ${pyInfo.executable} 安装缺失依赖：${missing.join(', ')}（优先清华镜像）...`,
  );
  const tsinghuaArgs = [
    ...pyInfo.argsPrefix,
    '-m',
    'pip',
    'install',
    '--disable-pip-version-check',
    '-i',
    'https://pypi.tuna.tsinghua.edu.cn/simple',
    '--trusted-host',
    'pypi.tuna.tsinghua.edu.cn',
    ...missing,
  ];
  try {
    await execFileAsync(pyInfo.command, tsinghuaArgs, {
      timeout: 300_000,
      windowsHide: true,
    });
    logs.push(`[python-dsp] 依赖安装完成：${missing.join(', ')}`);
  } catch {
    logs.push('[python-dsp] 清华源安装失败，正在回退官方 PyPI 重试...');
    await execFileAsync(
      pyInfo.command,
      [...pyInfo.argsPrefix, '-m', 'pip', 'install', '--disable-pip-version-check', ...missing],
      { timeout: 300_000, windowsHide: true },
    );
    logs.push(`[python-dsp] 官方 PyPI 依赖安装完成：${missing.join(', ')}`);
  }
}

export async function runEnvDoctorRepair(
  action: EnvRepairAction,
): Promise<EnvRepairResult> {
  const logs: string[] = [];
  let ok = true;

  try {
    if (action === 'all' || action === 'runtime-dirs') {
      await repairRuntimeDirs(logs);
    }
    if (action === 'all' || action === 'secrets') {
      await repairSecrets(logs);
    }
    if (action === 'all' || action === 'ffmpeg') {
      const f = findBinary('ffmpeg') || 'ffmpeg';
      const p = await probeBinaryVersion(f);
      if (!p.ok || action === 'ffmpeg') {
        await repairFfmpeg(logs);
      }
    }
    if (action === 'chromium') {
      await repairChromium(logs);
    } else if (action === 'all') {
      const hasSetup = fs.existsSync(
        path.join(config.repoRoot, 'apps/render-worker/dist/setup-browser.js'),
      );
      if (hasSetup && !findChromiumInDir(config.browsersDir)) {
        await repairChromium(logs);
      }
    }
    if (action === 'python-dsp') {
      await repairPythonDsp(logs, true);
    } else if (action === 'all') {
      await repairPythonDsp(logs, false);
    }
  } catch (err) {
    ok = false;
    logs.push(`[error] 修复过程中发生错误：${err instanceof Error ? err.message : String(err)}`);
  }

  const report = await runEnvDoctorCheck();
  if (report.failCount > 0) {
    ok = false;
  }
  return {
    ok,
    action,
    logs,
    report,
  };
}
