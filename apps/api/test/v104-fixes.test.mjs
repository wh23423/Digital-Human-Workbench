import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

let tempRoot;
let apiServer;
let apiBaseUrl;
let config;
let db;

function authHeaders(extra = {}) {
  return {
    'X-Workbench-Token': config.apiAuthToken,
    ...extra,
  };
}

function workerHeaders(extra = {}) {
  return {
    'X-Worker-Token': config.workerToken,
    ...extra,
  };
}

async function apiJson(urlPath, init = {}) {
  const resp = await fetch(`${apiBaseUrl}${urlPath}`, {
    ...init,
    headers: {
      ...authHeaders(),
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  const text = await resp.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: resp.status, data };
}

function rawRequest(hostHeader, urlPath) {
  return new Promise((resolve, reject) => {
    const url = new URL(apiBaseUrl);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: url.port,
        path: urlPath,
        method: 'GET',
        headers: {
          Host: hostHeader,
          'X-Workbench-Token': config.apiAuthToken,
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function insertAsset(row) {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO assets (
      id, project_id, kind, name, mime_type, storage_key, sha256, size_bytes,
      width, height, duration_ms, fps, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.projectId,
    row.kind,
    row.name,
    row.mimeType,
    row.storageKey,
    row.sha256 || 'a'.repeat(64),
    row.sizeBytes || 128,
    row.width ?? 1080,
    row.height ?? 1920,
    row.durationMs ?? 1000,
    row.fps ?? 30,
    row.status,
    row.createdAt || now,
  );
}

before(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhw-v104-'));
  const rt = path.join(tempRoot, 'runtime');
  process.env.RUNTIME_ROOT = rt;
  process.env.DATA_DIR = path.join(rt, 'data');
  process.env.STORAGE_DIR = path.join(rt, 'storage');
  process.env.TEMP_DIR = path.join(rt, 'temp');
  process.env.BUNDLES_DIR = path.join(rt, 'bundles');
  process.env.BROWSERS_DIR = path.join(rt, 'browsers');
  process.env.LOGS_DIR = path.join(rt, 'logs');
  process.env.DISABLE_LOCAL_AUTH = 'false';
  process.env.API_PORT = '3210';
  delete process.env.API_AUTH_TOKEN;
  delete process.env.WORKER_TOKEN;
  delete process.env.ALLOWED_HOSTS;
  delete process.env.ALLOW_LAN_HOSTS;
  delete process.env.DHW_DISABLE_MEDIA_TOOLS;

  const cfgMod = await import('../dist/config.js');
  config = cfgMod.config;
  const dbMod = await import('../dist/db.js');
  db = dbMod.db;
  const appMod = await import('../dist/index.js');
  const app = appMod.createApp();
  await new Promise((resolve) => {
    apiServer = app.listen(0, '127.0.0.1', () => {
      const addr = apiServer.address();
      apiBaseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  delete process.env.DHW_DISABLE_MEDIA_TOOLS;
  delete process.env.ALLOW_LAN_HOSTS;
  if (apiServer) {
    await new Promise((resolve) => apiServer.close(() => resolve()));
  }
  try {
    db?.close();
  } catch {
    // ignore
  }
  if (tempRoot && fs.existsSync(tempRoot)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('N-004 / N-201: health version and MCP snippets include the auth token', async () => {
  const health = await apiJson('/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.version, '1.0.5');
  assert.equal(typeof health.data.ffmpegAvailable, 'boolean');
  assert.equal(health.data.runtimeRoot, undefined);
  assert.equal(health.data.dataDir, undefined);

  const info = await apiJson('/api/mcp/info');
  assert.equal(info.status, 200);
  assert.equal(info.data.serverVersion, '1.0.5');
  assert.match(info.data.codexConfigSnippet, /Authorization/);
  assert.match(info.data.codexStdioConfigSnippet, /WORKBENCH_AUTH_TOKEN/);
  assert.match(info.data.clientConfigSnippet.mcpServers['digital-human-workbench'].headers.Authorization, /^Bearer /);
});

test('N-002 / N-003: host rejection names the configured port and LAN hosts can be allowed', async () => {
  const blocked = await rawRequest('203.0.113.9', '/health');
  assert.equal(blocked.status, 403);
  assert.match(blocked.body, new RegExp(`127\\.0\\.0\\.1:${config.apiPort}`));
  assert.doesNotMatch(blocked.body, /:3001/);

  const lanBlocked = await rawRequest('192.168.1.20', '/health');
  assert.equal(lanBlocked.status, 403);

  process.env.ALLOW_LAN_HOSTS = 'true';
  const lanOk = await rawRequest('192.168.1.20', '/health');
  assert.equal(lanOk.status, 200);
  delete process.env.ALLOW_LAN_HOSTS;
});

test('N-204: missing project subresources are 404 and outputs omit absolute paths', async () => {
  const missing = await apiJson('/api/video-projects/proj_missing/assets');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, 'PROJECT_NOT_FOUND');

  const outputs = await apiJson('/api/video-projects/proj_default/outputs');
  assert.equal(outputs.status, 200);
  assert.equal(outputs.data.storageDirs.storageRoot, undefined);
  assert.match(outputs.data.storageDirs.rendersDir, /^projects\/proj_default\/renders$/);
  assert.doesNotMatch(JSON.stringify(outputs.data), /[A-Za-z]:\\/);
});

test('N-202: unknown narration engine returns 400 with the supported list', async () => {
  const res = await apiJson('/api/video-projects/proj_default/narrations', {
    method: 'POST',
    body: JSON.stringify({ text: '测试', engine: 'zzz' }),
  });
  assert.equal(res.status, 400);
  assert.equal(res.data.code, 'INVALID_ENGINE');
  assert.match(res.data.error, /breeze-local/);
  assert.match(res.data.error, /windows-sapi/);
});

test('N-206: empty Breeze cloud config is rejected', async () => {
  const res = await apiJson('/api/breeze-cloud/config', {
    method: 'PUT',
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 400);
  assert.equal(res.data.code, 'EMPTY_CONFIG');
});

test('N-205 / F-20: drafts skip pending assets and can import another project portrait', async () => {
  const created = await apiJson('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: '其他项目' }),
  });
  assert.equal(created.status, 201);
  const otherId = created.data.project.id;

  insertAsset({
    id: 'ast_pending_narr',
    projectId: 'proj_default',
    kind: 'narration',
    name: '未完成口播',
    mimeType: 'audio/wav',
    storageKey: 'projects/proj_default/assets/pending-narr.wav',
    status: 'pending',
  });
  insertAsset({
    id: 'ast_ready_narr',
    projectId: 'proj_default',
    kind: 'narration',
    name: '就绪口播',
    mimeType: 'audio/wav',
    storageKey: 'projects/proj_default/assets/ready-narr.wav',
    status: 'ready',
    durationMs: 4000,
  });
  const portraitKey = 'projects/other/assets/portrait.png';
  const portraitPath = path.join(config.storageDir, portraitKey);
  fs.mkdirSync(path.dirname(portraitPath), { recursive: true });
  fs.writeFileSync(portraitPath, Buffer.from('cross-project-portrait'));
  insertAsset({
    id: 'ast_foreign_portrait',
    projectId: otherId,
    kind: 'portrait',
    name: '跨项目形象',
    mimeType: 'image/png',
    storageKey: portraitKey,
    sha256: 'b'.repeat(64),
    status: 'ready',
    durationMs: null,
  });

  const draft = await apiJson('/api/video-projects/proj_default/drafts', {
    method: 'POST',
    body: JSON.stringify({
      narrationAssetId: 'ast_pending_narr',
      portraitAssetId: 'ast_foreign_portrait',
      layoutMode: 'full-avatar',
      captions: [{ text: '你好', startFrame: 0, endFrame: 30 }],
    }),
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  assert.equal(draft.data.timeline.narration.assetId, 'ast_ready_narr');
  assert.notEqual(draft.data.timeline.clips[0].assetId, 'ast_foreign_portrait');
  const copied = db
    .prepare(
      `SELECT id, storage_key, status FROM assets
       WHERE project_id = ? AND kind = 'portrait' AND id != ?`,
    )
    .get('proj_default', 'ast_foreign_portrait');
  assert.ok(copied);
  assert.equal(copied.status, 'ready');
  assert.notEqual(copied.storage_key, portraitKey);
  assert.equal(
    fs.readFileSync(path.join(config.storageDir, copied.storage_key)).toString(),
    'cross-project-portrait',
  );
});

test('F-10: stale draft save returns Chinese conflict and overwrite saves', async () => {
  const created = await apiJson('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: '冲突项目' }),
  });
  assert.equal(created.status, 201);
  const projectId = created.data.project.id;
  insertAsset({
    id: 'ast_conflict_narr',
    projectId,
    kind: 'narration',
    name: '冲突口播',
    mimeType: 'audio/wav',
    storageKey: 'projects/proj_default/assets/conflict-narr.wav',
    status: 'ready',
    durationMs: 2000,
  });
  insertAsset({
    id: 'ast_conflict_portrait',
    projectId,
    kind: 'portrait',
    name: '冲突形象',
    mimeType: 'image/png',
    storageKey: 'projects/proj_default/assets/conflict-portrait.png',
    status: 'ready',
    durationMs: null,
  });
  const timeline = {
    schemaVersion: 1,
    templateId: 'vertical-explainer',
    templateVersion: '1.0.0',
    canvas: { width: 1080, height: 1920, fps: 30 },
    durationInFrames: 60,
    narration: { assetId: 'ast_conflict_narr', startFrame: 0 },
    clips: [
      {
        assetId: 'ast_conflict_portrait',
        kind: 'avatar',
        startFrame: 0,
        endFrame: 60,
        sourceStartFrame: 0,
      },
    ],
    captions: [{ text: '旧字幕', startFrame: 0, endFrame: 30 }],
  };
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO drafts (
      id, project_id, revision, template_id, template_version, narration_asset_id,
      timeline_json, status, created_at
    ) VALUES (?, ?, 1, 'vertical-explainer', '1.0.0', 'ast_conflict_narr', ?, 'draft', ?)`,
  ).run('dft_old', projectId, JSON.stringify(timeline), now);
  db.prepare(
    `INSERT INTO drafts (
      id, project_id, revision, template_id, template_version, narration_asset_id,
      timeline_json, status, created_at
    ) VALUES (?, ?, 2, 'vertical-explainer', '1.0.0', 'ast_conflict_narr', ?, 'draft', ?)`,
  ).run('dft_new', projectId, JSON.stringify(timeline), now);

  const conflict = await apiJson(`/api/video-projects/${projectId}/drafts/1`, {
    method: 'PUT',
    body: JSON.stringify({
      timeline: { ...timeline, captions: [{ text: '新字幕', startFrame: 0, endFrame: 30 }] },
    }),
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.code, 'DRAFT_CONFLICT');
  assert.match(conflict.data.error, /草稿版本冲突/);

  const overwritten = await apiJson(`/api/video-projects/${projectId}/drafts/1`, {
    method: 'PUT',
    body: JSON.stringify({
      overwrite: true,
      timeline: { ...timeline, captions: [{ text: '覆盖字幕', startFrame: 0, endFrame: 30 }] },
    }),
  });
  assert.equal(overwritten.status, 200, JSON.stringify(overwritten.data));
  assert.equal(overwritten.data.timeline.captions[0].text, '覆盖字幕');
});

test('F-03: deleting an asset referenced by another project draft is blocked', async () => {
  const created = await apiJson('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: '引用项目' }),
  });
  const otherId = created.data.project.id;
  insertAsset({
    id: 'ast_shared_music',
    projectId: 'proj_default',
    kind: 'music',
    name: '被引用配乐',
    mimeType: 'audio/wav',
    storageKey: 'projects/proj_default/assets/shared-music.wav',
    status: 'ready',
  });
  const timeline = {
    schemaVersion: 1,
    templateId: 'vertical-explainer',
    templateVersion: '1.0.0',
    canvas: { width: 1080, height: 1920, fps: 30 },
    durationInFrames: 30,
    narration: { assetId: 'ast_other_narr', startFrame: 0 },
    clips: [
      {
        assetId: 'ast_other_clip',
        kind: 'image',
        startFrame: 0,
        endFrame: 30,
        sourceStartFrame: 0,
      },
    ],
    music: { assetId: 'ast_shared_music', volume: 0.1, startFrame: 0 },
  };
  db.prepare(
    `INSERT INTO drafts (
      id, project_id, revision, template_id, template_version, narration_asset_id,
      timeline_json, status, created_at
    ) VALUES ('dft_other_ref', ?, 1, 'vertical-explainer', '1.0.0', NULL, ?, 'draft', ?)`,
  ).run(otherId, JSON.stringify(timeline), new Date().toISOString());

  const removed = await apiJson('/api/video-projects/proj_default/assets/ast_shared_music', {
    method: 'DELETE',
  });
  assert.equal(removed.status, 409);
  assert.match(removed.data.error, /草稿/);
});

test('D-02 / N-203 / B-14: lease expiry does not burn an attempt, bare fail succeeds, sha256 is required', async () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO jobs (
      id, project_id, type, status, stage, progress, attempt, max_attempts, stall_reclaims,
      lease_token, lease_expires_at, payload_json, created_at, updated_at
    ) VALUES (
      'job_stall', 'proj_default', 'render', 'running', 'rendering', 0.4, 1, 3, 0,
      'lease-stall', ?, ?, ?, ?
    )`,
  ).run(
    past,
    JSON.stringify({
      templateId: 'vertical-explainer',
      templateVersion: '1.0.0',
      timeline: {
        schemaVersion: 1,
        templateId: 'vertical-explainer',
        templateVersion: '1.0.0',
        canvas: { width: 1080, height: 1920, fps: 30 },
        durationInFrames: 30,
        narration: { assetId: 'ast_ready_narr', startFrame: 0 },
        clips: [
          {
            assetId: 'ast_ready_narr',
            kind: 'broll',
            startFrame: 0,
            endFrame: 30,
            sourceStartFrame: 0,
          },
        ],
        captions: [],
      },
    }),
    now,
    now,
  );

  const claim = await fetch(`${apiBaseUrl}/internal/render-jobs/claim`, {
    method: 'POST',
    headers: workerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      workerId: 'worker-v104',
      supportedTemplates: [{ templateId: 'vertical-explainer', templateVersion: '1.0.0' }],
    }),
  });
  assert.equal(claim.status, 200);
  const claimed = await claim.json();
  assert.equal(claimed.jobId, 'job_stall');
  assert.equal(claimed.attempt, 1);
  const stalled = db.prepare('SELECT stall_reclaims, attempt FROM jobs WHERE id = ?').get('job_stall');
  assert.equal(stalled.stall_reclaims, 1);
  assert.equal(stalled.attempt, 1);

  const future = new Date(Date.now() + 120_000).toISOString();
  db.prepare(
    `INSERT INTO jobs (
      id, project_id, type, status, stage, progress, attempt, max_attempts,
      lease_token, lease_expires_at, created_at, updated_at
    ) VALUES (
      'job_bare_fail', 'proj_default', 'render', 'running', 'rendering', 0.2, 1, 3,
      'lease-fail', ?, ?, ?
    )`,
  ).run(future, now, now);
  const failed = await fetch(`${apiBaseUrl}/internal/render-jobs/job_bare_fail/fail`, {
    method: 'POST',
    headers: workerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ leaseToken: 'lease-fail' }),
  });
  assert.equal(failed.status, 200, await failed.text());
  const failedRow = db.prepare('SELECT status, error_code, error_message FROM jobs WHERE id = ?').get('job_bare_fail');
  assert.equal(failedRow.status, 'failed');
  assert.equal(failedRow.error_code, 'WORKER_FAIL');
  assert.match(failedRow.error_message, /未提供失败原因/);

  const missingHash = await fetch(`${apiBaseUrl}/internal/render-jobs/job_stall/complete`, {
    method: 'POST',
    headers: workerHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      leaseToken: claimed.leaseToken,
      outputKey: 'projects/proj_default/renders/job_stall/attempt-1.mp4',
    }),
  });
  assert.equal(missingHash.status, 400);
});

test('A-15: missing ffmpeg keeps the upload pending and returns Chinese 503', async () => {
  const created = await apiJson('/api/video-projects/proj_default/assets', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'audio',
      name: 'probe-me.wav',
      mimeType: 'audio/wav',
    }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const storageKey = created.data.storageKey;
  const abs = path.join(config.storageDir, storageKey);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.from('not-a-real-media-file'));

  process.env.DHW_DISABLE_MEDIA_TOOLS = '1';
  const done = await apiJson(
    `/api/video-projects/proj_default/assets/${created.data.assetId}/complete`,
    { method: 'POST' },
  );
  delete process.env.DHW_DISABLE_MEDIA_TOOLS;
  assert.equal(done.status, 503, JSON.stringify(done.data));
  assert.equal(done.data.code, 'FFMPEG_MISSING');
  assert.match(done.data.error, /FFmpeg/);
  assert.equal(fs.existsSync(abs), true);
  const row = db.prepare('SELECT status FROM assets WHERE id = ?').get(created.data.assetId);
  assert.equal(row.status, 'pending');
});

test('F-23: MCP get_status rejects an unknown project and still allows an empty status call', async () => {
  const bad = await apiJson('/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'workbench_get_status', arguments: { projectId: 'nope' } },
    }),
  });
  assert.equal(bad.status, 200);
  assert.equal(bad.data.result.isError, true);
  assert.match(bad.data.result.content[0].text, /nope/);

  const ok = await apiJson('/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'workbench_get_status', arguments: {} },
    }),
  });
  assert.equal(ok.status, 200);
  assert.notEqual(ok.data.result.isError, true);

  const missingProject = await apiJson('/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'workbench_generate_draft', arguments: {} },
    }),
  });
  assert.equal(missingProject.data.result.isError, true);
  assert.match(missingProject.data.result.content[0].text, /projectId/);
});

test('V-001: public /health does not echo runtime paths', async () => {
  const resp = await fetch(`${apiBaseUrl}/health`);
  const text = await resp.text();
  assert.equal(resp.status, 200);
  const body = JSON.parse(text);
  assert.equal(body.ok, true);
  assert.equal(body.runtimeRoot, undefined);
  assert.equal(body.dataDir, undefined);
  assert.equal(text.includes(config.runtimeRoot), false);
  assert.equal(text.includes(config.dataDir), false);
  for (const value of Object.values(body)) {
    if (typeof value === 'string') {
      assert.doesNotMatch(value, /^(?:\/|[A-Za-z]:\\)/);
    }
  }
});

test('V-002: reusing an avatar copies the file, and deleting the source keeps the target readable', async () => {
  const source = await apiJson('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: '形象来源' }),
  });
  const target = await apiJson('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: '形象目标' }),
  });
  assert.equal(source.status, 201);
  assert.equal(target.status, 201);
  const sourceId = source.data.project.id;
  const targetId = target.data.project.id;
  const bytes = Buffer.from('portrait-file-v002');
  const sourceKey = `projects/${sourceId}/assets/source-portrait.png`;
  const sourcePath = path.join(config.storageDir, sourceKey);
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, bytes);
  insertAsset({
    id: 'ast_v002_source',
    projectId: sourceId,
    kind: 'portrait',
    name: '来源形象.png',
    mimeType: 'image/png',
    storageKey: sourceKey,
    sha256: 'c'.repeat(64),
    status: 'ready',
    durationMs: null,
  });

  const profile = await apiJson('/api/avatar-profiles', {
    method: 'POST',
    body: JSON.stringify({
      projectId: sourceId,
      name: '来源档案',
      primaryImageAssetId: 'ast_v002_source',
      autoConfigure: false,
      setAsDefault: false,
    }),
  });
  assert.equal(profile.status, 201, JSON.stringify(profile.data));
  const profileId = profile.data.profile.id;

  const reused = await apiJson(`/api/avatar-profiles/${profileId}/use-in-project`, {
    method: 'POST',
    body: JSON.stringify({ projectId: targetId }),
  });
  assert.equal(reused.status, 200, JSON.stringify(reused.data));
  const targetAssetId = reused.data.portraitAssetId;
  assert.notEqual(targetAssetId, 'ast_v002_source');
  const targetRow = db
    .prepare('SELECT storage_key, status FROM assets WHERE id = ?')
    .get(targetAssetId);
  assert.equal(targetRow.status, 'ready');
  assert.notEqual(targetRow.storage_key, sourceKey);
  const targetPath = path.join(config.storageDir, targetRow.storage_key);
  assert.equal(fs.readFileSync(targetPath).equals(bytes), true);

  const unlinked = await apiJson(`/api/avatar-profiles/${profileId}`, { method: 'DELETE' });
  assert.equal(unlinked.status, 200, JSON.stringify(unlinked.data));
  const removed = await apiJson(`/api/video-projects/${sourceId}/assets/ast_v002_source`, {
    method: 'DELETE',
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(fs.existsSync(sourcePath), false);
  assert.equal(fs.readFileSync(targetPath).equals(bytes), true);

  const sharedKey = `projects/${sourceId}/assets/legacy-shared.png`;
  const sharedPath = path.join(config.storageDir, sharedKey);
  fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
  fs.writeFileSync(sharedPath, Buffer.from('legacy-shared'));
  insertAsset({
    id: 'ast_v002_legacy_a',
    projectId: sourceId,
    kind: 'image',
    name: '旧共享.png',
    mimeType: 'image/png',
    storageKey: sharedKey,
    sha256: 'd'.repeat(64),
    status: 'ready',
  });
  insertAsset({
    id: 'ast_v002_legacy_b',
    projectId: targetId,
    kind: 'image',
    name: '旧共享.png',
    mimeType: 'image/png',
    storageKey: sharedKey,
    sha256: 'd'.repeat(64),
    status: 'ready',
  });
  const dropLegacy = await apiJson(`/api/video-projects/${sourceId}/assets/ast_v002_legacy_a`, {
    method: 'DELETE',
  });
  assert.equal(dropLegacy.status, 200, JSON.stringify(dropLegacy.data));
  assert.equal(fs.readFileSync(sharedPath).toString(), 'legacy-shared');
  const dropLast = await apiJson(`/api/video-projects/${targetId}/assets/ast_v002_legacy_b`, {
    method: 'DELETE',
  });
  assert.equal(dropLast.status, 200);
  assert.equal(fs.existsSync(sharedPath), false);
});

test('V-107 / F-03: upload type must match the file, and a mismatched file is not marked ready', async () => {
  const declared = await apiJson('/api/video-projects/proj_default/assets', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'audio',
      name: 'portrait.png',
      mimeType: 'image/png',
    }),
  });
  assert.equal(declared.status, 400);
  assert.equal(declared.data.code, 'ASSET_KIND_MISMATCH');
  assert.match(declared.data.error, /图片|类型/);
  assert.doesNotMatch(declared.data.error, /unsupported mimeType/);

  const created = await apiJson('/api/video-projects/proj_default/assets', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'audio',
      name: 'hidden.png',
      mimeType: 'application/octet-stream',
    }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  fs.writeFileSync(path.join(config.storageDir, created.data.storageKey), png);
  const completed = await apiJson(
    `/api/video-projects/proj_default/assets/${created.data.assetId}/complete`,
    { method: 'POST' },
  );
  assert.equal(completed.status, 400, JSON.stringify(completed.data));
  assert.equal(completed.data.code, 'ASSET_KIND_MISMATCH');
  const row = db.prepare('SELECT status, kind FROM assets WHERE id = ?').get(created.data.assetId);
  assert.equal(row.status, 'failed');
  assert.notEqual(row.status, 'ready');
});

test('source contracts for portable worker, progress, onboarding, scripts and ffmpeg pin', () => {
  const pack = fs.readFileSync(path.join(repoRoot, 'scripts/pack-portable.mjs'), 'utf8');
  assert.match(pack, /apps\/render-worker/);
  assert.match(pack, /v1\.0\.5/);
  const progress = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/HackerProgressBar.tsx'),
    'utf8',
  );
  assert.doesNotMatch(progress, /Math\.exp/);
  const app = fs.readFileSync(path.join(repoRoot, 'apps/web/src/App.tsx'), 'utf8');
  assert.match(app, /dhw:onboardingDismissed/);
  assert.match(app, /generate-disabled-reason/);
  assert.match(app, /已入库/);
  assert.match(app, /projectHydratedRef/);
  const doctor = fs.readFileSync(path.join(repoRoot, 'apps/api/src/env-doctor.ts'), 'utf8');
  assert.match(doctor, /d760e1b3574402ed18b4865851f87d87e73965a982e6453212df8621fed1c508/);
  const start = fs.readFileSync(path.join(repoRoot, 'scripts/start-local.ps1'), 'utf8');
  assert.doesNotMatch(start, /E:\/DigitalHumanRuntime/);
  const smoke = fs.readFileSync(path.join(repoRoot, 'scripts/smoke-test.mjs'), 'utf8');
  assert.match(smoke, /process\.kill\(-proc\.pid/);
  const harness = fs.readFileSync(path.join(repoRoot, 'scripts/e2e/runtime-harness.mjs'), 'utf8');
  assert.doesNotMatch(harness, /E:\\\\DigitalHumanRuntime/);
});
