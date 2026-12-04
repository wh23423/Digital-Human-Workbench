import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const REQUIRED_DSP_PACKAGES = [
  'librosa',
  'pyloudnorm',
  'soundfile',
  'scipy',
] as const;

export const OPTIONAL_DSP_PACKAGES = ['nara_wpe'] as const;

export interface PythonCandidate {
  command: string;
  argsPrefix: string[];
  source: 'env' | 'breeze-venv' | 'system';
}

export interface PythonProbeInfo {
  command: string;
  argsPrefix: string[];
  displayCmd: string;
  executable: string;
  version: string;
  major: number;
  minor: number;
  supported: boolean;
  dspPackages: Record<string, boolean>;
  missingDspPackages: string[];
  dspReady: boolean;
  wpeSupported: boolean;
  source: 'env' | 'breeze-venv' | 'system';
}

const DSP_PROBE_SCRIPT = [
  'import importlib.util, json, sys',
  'req = ["librosa", "pyloudnorm", "soundfile", "scipy"]',
  'opt = ["nara_wpe"]',
  'pkgs = {m: importlib.util.find_spec(m) is not None for m in (req + opt)}',
  'print(json.dumps({"major": sys.version_info.major, "minor": sys.version_info.minor, "micro": sys.version_info.micro, "executable": sys.executable, "packages": pkgs}))',
].join('; ');

export function buildPythonCandidates(breezePython?: string): PythonCandidate[] {
  const list: PythonCandidate[] = [];
  const envPy = process.env.PYTHON_BIN?.trim();
  if (envPy) {
    list.push({ command: envPy, argsPrefix: [], source: 'env' });
  }
  if (breezePython && fs.existsSync(breezePython)) {
    list.push({ command: breezePython, argsPrefix: [], source: 'breeze-venv' });
  }

  if (process.platform === 'win32') {
    list.push(
      { command: 'py', argsPrefix: ['-3.12'], source: 'system' },
      { command: 'py', argsPrefix: ['-3.11'], source: 'system' },
      { command: 'py', argsPrefix: ['-3.10'], source: 'system' },
      { command: 'python', argsPrefix: [], source: 'system' },
      { command: 'python3', argsPrefix: [], source: 'system' },
    );
    const localAppData = process.env.LOCALAPPDATA || '';
    const stdPaths = [
      localAppData ? path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe') : '',
      localAppData ? path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe') : '',
      localAppData ? path.join(localAppData, 'Programs', 'Python', 'Python310', 'python.exe') : '',
      'C:\\Python312\\python.exe',
      'C:\\Python311\\python.exe',
      'C:\\Python310\\python.exe',
    ].filter(Boolean);
    for (const p of stdPaths) {
      if (fs.existsSync(p)) {
        list.push({ command: p, argsPrefix: [], source: 'system' });
      }
    }
  } else {
    list.push(
      { command: 'python3.12', argsPrefix: [], source: 'system' },
      { command: 'python3.11', argsPrefix: [], source: 'system' },
      { command: 'python3.10', argsPrefix: [], source: 'system' },
      { command: 'python3', argsPrefix: [], source: 'system' },
      { command: 'python', argsPrefix: [], source: 'system' },
    );
  }
  return list;
}

export async function probePythonVersionOnly(
  binPath: string,
  argsPrefix: string[] = [],
): Promise<{ ok: boolean; version: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(binPath, [...argsPrefix, '--version'], {
      timeout: 5000,
      windowsHide: true,
    });
    const out = `${stdout || ''} ${stderr || ''}`.trim();
    const m = out.match(/Python\s+(\d+\.\d+\.\d+)/i);
    if (m) {
      return { ok: true, version: `Python ${m[1]}` };
    }
    return { ok: false, version: '未检测到' };
  } catch {
    return { ok: false, version: '未检测到' };
  }
}

async function inspectCandidate(cand: PythonCandidate): Promise<PythonProbeInfo | null> {
  try {
    const { stdout } = await execFileAsync(
      cand.command,
      [...cand.argsPrefix, '-c', DSP_PROBE_SCRIPT],
      { timeout: 6000, windowsHide: true },
    );
    const line = (stdout || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    if (!line) return null;
    const parsed = JSON.parse(line) as {
      major: number;
      minor: number;
      micro: number;
      executable: string;
      packages: Record<string, boolean>;
    };
    const major = Number(parsed.major) || 0;
    const minor = Number(parsed.minor) || 0;
    const micro = Number(parsed.micro) || 0;
    const version = `${major}.${minor}.${micro}`;
    const supported = major === 3 && minor >= 10 && minor <= 13;
    const dspPackages = parsed.packages || {};
    const missingDspPackages = REQUIRED_DSP_PACKAGES.filter((pkg) => !dspPackages[pkg]);
    const dspReady = missingDspPackages.length === 0;
    return {
      command: cand.command,
      argsPrefix: cand.argsPrefix,
      displayCmd: [cand.command, ...cand.argsPrefix].join(' '),
      executable: parsed.executable || cand.command,
      version,
      major,
      minor,
      supported,
      dspPackages,
      missingDspPackages,
      dspReady,
      wpeSupported: Boolean(dspPackages.nara_wpe),
      source: cand.source,
    };
  } catch {
    return null;
  }
}

export async function detectBestPython(options?: {
  breezePython?: string;
  preferDspReady?: boolean;
}): Promise<PythonProbeInfo | null> {
  const candidates = buildPythonCandidates(options?.breezePython);
  const preferDspReady = options?.preferDspReady ?? true;
  const seenExes = new Set<string>();
  const found: PythonProbeInfo[] = [];

  for (const cand of candidates) {
    const info = await inspectCandidate(cand);
    if (!info) continue;
    const key = path.resolve(info.executable).toLowerCase();
    if (seenExes.has(key)) continue;
    seenExes.add(key);
    found.push(info);
    // Early return on ideal match
    if (preferDspReady && info.supported && info.dspReady) {
      return info;
    }
    if (!preferDspReady && info.supported) {
      return info;
    }
  }

  if (found.length === 0) return null;
  if (preferDspReady) {
    const dspMatch = found.find((f) => f.dspReady);
    if (dspMatch) return dspMatch;
  }
  const supportedMatch = found.find((f) => f.supported);
  return supportedMatch || found[0];
}
