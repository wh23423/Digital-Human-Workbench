import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
let apiBase = 'http://127.0.0.1:3001';

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}
const runtimeRoot = process.env.RUNTIME_ROOT || path.join(repoRoot, 'runtime');

function resolveSmokeAuthToken() {
  const fromEnv = (process.env.WORKBENCH_AUTH_TOKEN || process.env.API_AUTH_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  const secretsPath = path.join(runtimeRoot, 'data', '.secrets.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    if (typeof parsed?.apiAuthToken === 'string' && parsed.apiAuthToken.trim()) {
      return parsed.apiAuthToken.trim();
    }
  } catch {
    // The API writes this file when it starts.
  }
  return '';
}

let smokeAuthToken = '';

function apiFetch(url, init = {}) {
  const headers = new Headers(init.headers || {});
  if (String(url).includes('/api/') && smokeAuthToken) {
    if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${smokeAuthToken}`);
    if (!headers.has('X-Workbench-Token')) headers.set('X-Workbench-Token', smokeAuthToken);
  }
  return fetch(url, { ...init, headers });
}
const tempRoot = process.env.TEMP_DIR || path.join(runtimeRoot, 'temp');
const inputDir = path.join(tempRoot, 'smoke-inputs');
const outputMp4 = path.join(tempRoot, 'smoke-output.mp4');

fs.mkdirSync(inputDir, { recursive: true });

async function generateFixtures() {
  console.log('[smoke] Generating 1080x1920 test fixtures with ffmpeg...');
  const portrait = path.join(inputDir, 'portrait.png');
  const broll = path.join(inputDir, 'broll.mp4');
  const recording = path.join(inputDir, 'recording.wav');
  const music = path.join(inputDir, 'music.wav');

  await execFileAsync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'color=c=#1e3a8a:s=1080x1920:d=1', '-frames:v', '1', '-update', '1', portrait,
  ]);
  if (process.env.SMOKE_STOP_AFTER === 'upload') {
    return { portrait, broll, recording, music };
  }
  await execFileAsync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=12',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', broll,
  ]);
  await execFileAsync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=15',
    '-af', 'volume=0.15', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '1', recording,
  ]);
  await execFileAsync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=165:duration=15',
    '-af', 'volume=0.08', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '1', music,
  ]);

  return { portrait, broll, recording, music };
}

function spawnService(filter, args, extraEnv = {}) {
  const unix = process.platform !== 'win32';
  const proc = spawn('pnpm', ['--filter', filter, ...args], {
    cwd: repoRoot,
    shell: !unix,
    detached: unix,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => process.stdout.write(`[${filter}] ${d}`));
  proc.stderr.on('data', (d) => process.stderr.write(`[${filter}:err] ${d}`));
  return proc;
}

async function waitForHealth() {
  for (let i = 0; i < 40; i++) {
    try {
      const resp = await fetch(`${apiBase}/health`);
      if (resp.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('API server did not become healthy in time');
}

async function uploadAsset(projectId, kind, filePath, mimeType) {
  const name = path.basename(filePath);
  const initResp = await apiFetch(`${apiBase}/api/video-projects/${projectId}/assets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, name, mimeType }),
  });
  assert.equal(initResp.status, 201);
  const { assetId, uploadUrl } = await initResp.json();

  const bytes = fs.readFileSync(filePath);
  const putResp = await fetch(uploadUrl, { method: 'PUT', body: bytes });
  assert.equal(putResp.status, 200);

  const compResp = await apiFetch(
    `${apiBase}/api/video-projects/${projectId}/assets/${assetId}/complete`,
    { method: 'POST' },
  );
  assert.equal(compResp.status, 200);
  const { asset } = await compResp.json();
  assert.equal(asset.status, 'ready');
  return asset;
}

function killService(proc) {
  if (!proc?.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {
    try {
      proc.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

async function main() {
  const fixtures = await generateFixtures();
  const port = process.env.SMOKE_API_PORT || String(await allocatePort());
  apiBase = `http://127.0.0.1:${port}`;
  const apiProc = spawnService('@dh/api', ['exec', 'tsx', 'src/index.ts'], {
    API_PORT: String(port),
    PUBLIC_API_BASE: apiBase,
  });
  let workerProc = null;

  try {
    await waitForHealth();
    smokeAuthToken = resolveSmokeAuthToken();
    if (!smokeAuthToken) {
      throw new Error(
        '找不到本地鉴权令牌。请设置 WORKBENCH_AUTH_TOKEN，或等待 API 写入 runtime/data/.secrets.json。',
      );
    }
    console.log('[smoke] API is healthy');

    const projectId = 'proj_default';
    const portrait = await uploadAsset(projectId, 'portrait', fixtures.portrait, 'image/png');
    if (process.env.SMOKE_STOP_AFTER === 'upload') {
      console.log(`[smoke] PASS first upload ${portrait.id}`);
      return;
    }
    workerProc = spawnService('@dh/render-worker', ['exec', 'tsx', 'src/index.ts']);
    const broll = await uploadAsset(projectId, 'broll', fixtures.broll, 'video/mp4');
    const recording = await uploadAsset(projectId, 'audio', fixtures.recording, 'audio/wav');
    const music = await uploadAsset(projectId, 'music', fixtures.music, 'audio/wav');

    // Test TTS entry
    const ttsResp = await apiFetch(`${apiBase}/api/video-projects/${projectId}/narrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '这是第一句测试。这是第二句测试。' }),
    });
    assert.equal(ttsResp.status, 201);

    // Test real recording entry (15s)
    const recResp = await apiFetch(`${apiBase}/api/video-projects/${projectId}/narrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audioAssetId: recording.id,
        text: '今天演示数字人工作台。中间切换到录屏展示。最后数字人总结收尾。',
      }),
    });
    assert.equal(recResp.status, 201);
    const recNar = await recResp.json();

    // Generate draft
    const draftResp = await apiFetch(`${apiBase}/api/video-projects/${projectId}/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        narrationAssetId: recNar.narrationAssetId,
        portraitAssetId: portrait.id,
        brollAssetIds: [broll.id],
        musicAssetId: music.id,
        captions: recNar.captions,
      }),
    });
    assert.equal(draftResp.status, 201);
    const draftData = await draftResp.json();
    console.log(`[smoke] Draft rev ${draftData.draft.revision} generated (${draftData.engine})`);

    // Generate avatar clips
    const avtResp = await apiFetch(
      `${apiBase}/api/video-projects/${projectId}/drafts/${draftData.draft.revision}/avatar-clips`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    assert.equal(avtResp.status, 200);
    const avtData = await avtResp.json();
    const avatarIdsBefore = avtData.timeline.clips
      .filter((c) => c.kind === 'avatar')
      .map((c) => c.assetId);
    assert.ok(avatarIdsBefore.length >= 1);

    // Edit captions & verify avatar clips reused
    const editedTimeline = structuredClone(avtData.timeline);
    editedTimeline.captions[0].text = '字幕已修改，数字人口播片段应直接复用！';
    const updResp = await apiFetch(
      `${apiBase}/api/video-projects/${projectId}/drafts/${avtData.draft.revision}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeline: editedTimeline }),
      },
    );
    assert.equal(updResp.status, 200);
    const updData = await updResp.json();
    const avatarIdsAfter = updData.timeline.clips
      .filter((c) => c.kind === 'avatar')
      .map((c) => c.assetId);
    assert.deepEqual(avatarIdsAfter, avatarIdsBefore);

    // Submit render with Idempotency-Key & verify deduplication
    const idemKey = `smoke-${Date.now()}`;
    const r1 = await apiFetch(`${apiBase}/api/video-projects/${projectId}/renders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
      body: JSON.stringify({ draftRevision: updData.draft.revision }),
    });
    assert.equal(r1.status, 202);
    const j1 = await r1.json();

    const r2 = await apiFetch(`${apiBase}/api/video-projects/${projectId}/renders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
      body: JSON.stringify({ draftRevision: updData.draft.revision }),
    });
    assert.equal(r2.status, 202);
    const j2 = await r2.json();
    assert.equal(j2.jobId, j1.jobId);
    assert.equal(j2.deduplicated, true);

    console.log(`[smoke] Waiting for render job ${j1.jobId} to finish...`);
    let finalJob = null;
    for (let i = 0; i < 120; i++) {
      if (workerProc.exitCode !== null) {
        throw new Error(`Render worker exited prematurely with code ${workerProc.exitCode}`);
      }
      await new Promise((r) => setTimeout(r, 1500));
      const stResp = await apiFetch(`${apiBase}/api/video-jobs/${j1.jobId}`);
      const stData = await stResp.json();
      finalJob = stData.job;
      if (finalJob.status === 'succeeded') break;
      if (finalJob.status === 'failed') {
        throw new Error(`Render job failed: ${finalJob.errorCode} ${finalJob.errorMessage}`);
      }
    }
    assert.equal(finalJob?.status, 'succeeded');

    // Download & ffprobe verify
    const dlResp = await apiFetch(`${apiBase}/api/video-jobs/${j1.jobId}/download`);
    assert.equal(dlResp.status, 200);
    const { downloadUrl } = await dlResp.json();
    const mp4Resp = await fetch(downloadUrl);
    assert.equal(mp4Resp.status, 200);
    fs.writeFileSync(outputMp4, Buffer.from(await mp4Resp.arrayBuffer()));

    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', outputMp4,
    ]);
    const probe = JSON.parse(stdout);
    const v = probe.streams.find((s) => s.codec_type === 'video');
    const a = probe.streams.find((s) => s.codec_type === 'audio');
    assert.equal(v.width, 1080);
    assert.equal(v.height, 1920);
    assert.equal(v.codec_name, 'h264');
    assert.equal(a.codec_name, 'aac');
    const dur = Number(probe.format.duration);
    assert.ok(dur >= 14.5 && dur <= 15.5, `Unexpected duration: ${dur}`);

    const leftover = fs
      .readdirSync(tempRoot)
      .filter((n) => n.startsWith(`${j1.jobId}-attempt-`));
    assert.equal(leftover.length, 0, 'Temp render directory was not cleaned up');

    console.log(
      `[smoke] PASS! Output MP4 verified: ${v.width}x${v.height}, ${v.codec_name}/${a.codec_name}, ${dur.toFixed(2)}s, ${fs.statSync(outputMp4).size} bytes`,
    );
  } finally {
    for (const p of [workerProc, apiProc]) {
      killService(p);
    }
    fs.rmSync(inputDir, { recursive: true, force: true });
    fs.rmSync(outputMp4, { force: true });
  }
}

main().catch((err) => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
