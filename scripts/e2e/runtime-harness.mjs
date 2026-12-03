import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../..');
export const PROD_DB_PATH =
  process.env.DHW_GUARD_DB_PATH ||
  path.join(os.tmpdir(), 'dhw-prod-db-guard', 'workbench.db');

export function captureProdDbSnapshot() {
  if (!fs.existsSync(PROD_DB_PATH)) {
    return { exists: false, size: 0, mtimeMs: 0 };
  }
  const st = fs.statSync(PROD_DB_PATH);
  return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
}

export function assertProdDbUntouched(before) {
  const after = captureProdDbSnapshot();
  assert.deepEqual(
    after,
    before,
    `Production DB ${PROD_DB_PATH} mutated! before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
  );
}

export async function allocateFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export async function ffprobeMedia(filePath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  return JSON.parse(stdout);
}

export async function generateDeterministicFixtures(fixturesDir) {
  fs.mkdirSync(fixturesDir, { recursive: true });
  const portrait = path.join(fixturesDir, 'portrait.png');
  const recording4s = path.join(fixturesDir, 'recording_4s.wav');
  const recording12s = path.join(fixturesDir, 'recording_12s.wav');
  const broll10s = path.join(fixturesDir, 'broll_10s.mp4');
  const mockAvatar10s = path.join(fixturesDir, 'mock_avatar_10s.mp4');
  const mockAvatar393s = path.join(fixturesDir, 'mock_avatar_3_93s.mp4');
  const mockAvatar1s = path.join(fixturesDir, 'mock_avatar_1s.mp4');

  const tasks = [
    ['ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=#0f2942:s=1080x1920:d=1', '-frames:v', '1', portrait]],
    ['ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '1', recording4s]],
    ['ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=12', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '1', recording12s]],
    ['ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=10', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an', broll10s]],
    ['ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=#0ea5e9:s=1080x1920:d=10:r=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an', mockAvatar10s]],
    ['ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=#06b6d4:s=1080x1920:d=4:r=30', '-frames:v', '118', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an', mockAvatar393s]],
    ['ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=#14b8a6:s=1080x1920:d=1:r=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an', mockAvatar1s]],
  ];

  await Promise.all(tasks.map(([cmd, args]) => execFileAsync(cmd, args)));

  return {
    portrait,
    recording4s,
    recording12s,
    broll10s,
    mockAvatar10s,
    mockAvatar393s,
    mockAvatar1s,
  };
}

async function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    // ignore
  }
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 400);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (proc.exitCode === null && proc.pid) {
    if (process.platform === 'win32') {
      await new Promise((resolve) => {
        const tk = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
          stdio: 'ignore',
        });
        tk.on('exit', resolve);
        tk.on('error', resolve);
      });
    } else {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }
}

export class TestRuntimeHarness {
  constructor({ mockBaseUrl, fixtures, preferTsx = false }) {
    this.mockBaseUrl = mockBaseUrl;
    this.fixtures = fixtures;
    this.preferTsx = preferTsx;
    this.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-e2e-heygen-'));
    for (const sub of ['storage', 'data', 'temp', 'bundles', 'browsers', 'logs']) {
      fs.mkdirSync(path.join(this.tmpRoot, sub), { recursive: true });
    }
    this.apiProc = null;
    this.apiBase = '';
    this.port = 0;
    this.logs = [];
    this.lastEnvOverrides = {};
  }

  buildEnv(envOverrides = {}) {
    return {
      ...process.env,
      RUNTIME_ROOT: this.tmpRoot,
      STORAGE_DIR: path.join(this.tmpRoot, 'storage'),
      DATA_DIR: path.join(this.tmpRoot, 'data'),
      TEMP_DIR: path.join(this.tmpRoot, 'temp'),
      BUNDLES_DIR: path.join(this.tmpRoot, 'bundles'),
      BROWSERS_DIR: path.join(this.tmpRoot, 'browsers'),
      LOGS_DIR: path.join(this.tmpRoot, 'logs'),
      API_HOST: '127.0.0.1',
      API_PORT: String(this.port),
      PUBLIC_API_BASE: this.apiBase,
      WORKER_TOKEN: 'e2e-worker-token',
      STORAGE_SIGNING_SECRET: 'e2e-signing-secret',
      BREEZE_LOCAL_URL: 'http://127.0.0.1:1',
      BREEZE_API_KEY: '',
      HEYGEN_API_KEY: envOverrides.HEYGEN_API_KEY ?? '',
      HEYGEN_API_BASE: envOverrides.HEYGEN_API_BASE ?? this.mockBaseUrl,
      HEYGEN_POLL_INTERVAL_MS: envOverrides.HEYGEN_POLL_INTERVAL_MS ?? '20',
      HEYGEN_TIMEOUT_MS: envOverrides.HEYGEN_TIMEOUT_MS ?? '4000',
      FAL_KEY: envOverrides.FAL_KEY ?? '',
      AGENT_API_KEY: '',
      ...envOverrides,
    };
  }

  async startApi(envOverrides = {}) {
    if (this.apiProc) {
      await this.stopApi();
    }
    this.lastEnvOverrides = { ...envOverrides };
    this.port = await allocateFreePort();
    this.apiBase = `http://127.0.0.1:${this.port}`;
    const env = this.buildEnv(envOverrides);

    const distEntry = path.join(REPO_ROOT, 'apps/api/dist/index.js');
    const tsxCli = path.join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
    const srcEntry = path.join(REPO_ROOT, 'apps/api/src/index.ts');

    let cmdArgs;
    if (!this.preferTsx && fs.existsSync(distEntry)) {
      cmdArgs = [distEntry];
    } else if (fs.existsSync(tsxCli)) {
      cmdArgs = [tsxCli, srcEntry];
    } else {
      throw new Error('Neither apps/api/dist/index.js nor tsx CLI is available');
    }

    this.logs = [];
    this.apiProc = spawn(process.execPath, cmdArgs, {
      cwd: REPO_ROOT,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.apiProc.stdout.on('data', (chunk) => this.logs.push(chunk.toString('utf8')));
    this.apiProc.stderr.on('data', (chunk) => this.logs.push(chunk.toString('utf8')));

    // Poll /health
    let health = null;
    for (let i = 0; i < 120; i++) {
      if (this.apiProc.exitCode !== null) {
        throw new Error(
          `@dh/api exited prematurely (${this.apiProc.exitCode}):\n${this.logs.join('')}`,
        );
      }
      try {
        const resp = await fetch(`${this.apiBase}/health`);
        if (resp.ok) {
          health = await resp.json();
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.ok(health && health.ok === true, `@dh/api /health failed:\n${this.logs.join('')}`);
    assert.equal(health.runtimeRoot, undefined);
    assert.equal(health.dataDir, undefined);
    const secretsPath = path.join(this.tmpRoot, 'data', '.secrets.json');
    const secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    const doctorResp = await fetch(`${this.apiBase}/api/system/env-check`, {
      headers: { 'X-Workbench-Token': secrets.apiAuthToken },
    });
    assert.equal(doctorResp.status, 200);
    const doctor = await doctorResp.json();
    assert.equal(
      path.resolve(doctor.runtimeRoot),
      path.resolve(this.tmpRoot),
      `runtimeRoot mismatch: ${doctor.runtimeRoot}`,
    );
    assert.equal(
      path.resolve(doctor.dataDir),
      path.resolve(path.join(this.tmpRoot, 'data')),
      `dataDir mismatch: ${doctor.dataDir}`,
    );
    assert.ok(
      !String(doctor.dataDir).toLowerCase().includes('digitalhumanruntime'),
      `Isolation violated! dataDir=${doctor.dataDir}`,
    );
    return health;
  }

  async restartApi(envOverrides = this.lastEnvOverrides) {
    await this.stopApi();
    return await this.startApi(envOverrides);
  }

  async stopApi() {
    if (this.apiProc) {
      await killProcessTree(this.apiProc);
      this.apiProc = null;
    }
  }

  getLogsText() {
    return this.logs.join('');
  }

  assertSecretNotInLogs(secret) {
    if (!secret) return;
    const text = this.getLogsText();
    assert.ok(!text.includes(secret), `Secret "${secret}" leaked into @dh/api stdout/stderr logs!`);
  }

  async request(method, urlPath, body = undefined, headers = {}) {
    const init = {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    };
    const resp = await fetch(`${this.apiBase}${urlPath}`, init);
    const raw = await resp.text();
    let json = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      json = null;
    }
    return { status: resp.status, headers: resp.headers, raw, json };
  }

  async uploadAsset(projectId, kind, filePath, mimeType) {
    const name = path.basename(filePath);
    const initRes = await this.request('POST', `/api/video-projects/${projectId}/assets`, {
      kind,
      name,
      mimeType,
    });
    assert.equal(initRes.status, 201, `Asset init failed: ${initRes.raw}`);
    const { assetId, uploadUrl } = initRes.json;

    const bytes = fs.readFileSync(filePath);
    const putResp = await fetch(uploadUrl, { method: 'PUT', body: bytes });
    assert.equal(putResp.status, 200, `Asset PUT upload failed: ${putResp.status}`);

    const compRes = await this.request(
      'POST',
      `/api/video-projects/${projectId}/assets/${assetId}/complete`,
    );
    assert.equal(compRes.status, 200, `Asset complete failed: ${compRes.raw}`);
    assert.equal(compRes.json.asset.status, 'ready');
    return compRes.json.asset;
  }

  async createDraftForProject({ withBroll = false, duration = '4s', projectName = 'E2E HeyGen Project' } = {}) {
    const projRes = await this.request('POST', '/api/projects', { name: projectName });
    assert.equal(projRes.status, 201, `Create project failed: ${projRes.raw}`);
    const projectId = projRes.json.project.id;

    const portrait = await this.uploadAsset(projectId, 'portrait', this.fixtures.portrait, 'image/png');
    const wavPath = duration === '12s' ? this.fixtures.recording12s : this.fixtures.recording4s;
    const recording = await this.uploadAsset(projectId, 'audio', wavPath, 'audio/wav');

    const brollAssetIds = [];
    if (withBroll) {
      const broll = await this.uploadAsset(projectId, 'broll', this.fixtures.broll10s, 'video/mp4');
      brollAssetIds.push(broll.id);
    }

    const narRes = await this.request('POST', `/api/video-projects/${projectId}/narrations`, {
      audioAssetId: recording.id,
      text:
        duration === '12s'
          ? '第一段数字人开场介绍。中间切入产品录屏演示画面。最后数字人总结收尾。'
          : '你好，这是一段数字人测试旁白。用于验证创作链路。',
    });
    assert.equal(narRes.status, 201, `Create narration failed: ${narRes.raw}`);

    const draftRes = await this.request('POST', `/api/video-projects/${projectId}/drafts`, {
      narrationAssetId: narRes.json.narrationAssetId,
      portraitAssetId: portrait.id,
      brollAssetIds,
      captions: narRes.json.captions,
    });
    assert.equal(draftRes.status, 201, `Create draft failed: ${draftRes.raw}`);

    return {
      projectId,
      portrait,
      recording,
      brollAssetIds,
      narration: narRes.json,
      draft: draftRes.json.draft,
      timeline: draftRes.json.timeline,
    };
  }

  resolveStorageFile(storageKey) {
    return path.join(this.tmpRoot, 'storage', storageKey);
  }

  async cleanup() {
    await this.stopApi();
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(this.tmpRoot, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }
}

export async function runCommand(cmd, args, cwd = REPO_ROOT, { timeoutMs = 120_000 } = {}) {
  return await new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      await killProcessTree(child);
      resolve({
        code: 1,
        stdout,
        stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms: ${cmd} ${args.join(' ')}`.trim(),
        timedOut: true,
      });
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: stderr + err.message });
    });
  });
}
