import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

let tempRoot;
let apiServer;
let apiPort;
let apiBaseUrl;
let config;
let db;

before(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhw-final-reg-'));
  const rt = path.join(tempRoot, 'runtime');
  process.env.RUNTIME_ROOT = rt;
  process.env.DATA_DIR = path.join(rt, 'data');
  process.env.STORAGE_DIR = path.join(rt, 'storage');
  process.env.TEMP_DIR = path.join(rt, 'temp');
  process.env.BUNDLES_DIR = path.join(rt, 'bundles');
  process.env.BROWSERS_DIR = path.join(rt, 'browsers');
  process.env.LOGS_DIR = path.join(rt, 'logs');
  process.env.DISABLE_LOCAL_AUTH = 'false';
  process.env.BREEZE_LOCAL_URL = 'http://127.0.0.1:1';
  process.env.BREEZE_DIR = path.join(rt, 'missing-breeze');
  process.env.BREEZE_PYTHON = path.join(rt, 'missing-python');
  delete process.env.API_AUTH_TOKEN;
  delete process.env.WORKER_TOKEN;
  delete process.env.STORAGE_SIGNING_SECRET;

  const cfgMod = await import('../dist/config.js');
  config = cfgMod.config;
  const dbMod = await import('../dist/db.js');
  db = dbMod.db;
  const appMod = await import('../dist/index.js');

  const app = appMod.createApp();
  await new Promise((resolve) => {
    apiServer = app.listen(0, '127.0.0.1', () => {
      const addr = apiServer.address();
      apiPort = addr.port;
      apiBaseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  if (apiServer) {
    apiServer.closeAllConnections?.();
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

function authHeaders(extra = {}) {
  return {
    'X-Workbench-Token': config.apiAuthToken,
    'Content-Type': 'application/json',
    ...extra,
  };
}

test('B-01 Host check: spoofed Host header is rejected with 403 HOST_FORBIDDEN', async () => {
  const res = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: apiPort,
        path: '/health',
        method: 'GET',
        headers: { Host: 'rebind.evil.example' },
      },
      (r) => {
        let body = '';
        r.on('data', (c) => (body += c));
        r.on('end', () => resolve({ status: r.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).code, 'HOST_FORBIDDEN');
});

test('A-14: unknown /api/* route returns JSON 404 instead of HTML', async () => {
  const resp = await fetch(`${apiBaseUrl}/api/definitely-does-not-exist`, {
    headers: authHeaders(),
  });
  assert.equal(resp.status, 404);
  assert.match(resp.headers.get('content-type') || '', /application\/json/);
  const json = await resp.json();
  assert.equal(json.code, 'NOT_FOUND');
});

test('F-02: POST /api/kaikou/voices with nonexistent project/asset returns 404 without crashing API', async () => {
  const resp = await fetch(`${apiBaseUrl}/api/kaikou/voices`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      projectId: 'proj_does_not_exist',
      name: 'bad',
      sceneLabel: 'x',
      refAssetId: 'ast_does_not_exist',
      refText: 'hello',
    }),
  });
  assert.equal(resp.status, 404);
  const json = await resp.json();
  assert.equal(json.code, 'PROJECT_NOT_FOUND');

  // Verify API server is still alive and healthy
  const health = await fetch(`${apiBaseUrl}/health`);
  assert.equal(health.status, 200);
});

test('A-11: POST /api/kaikou/audition/cleanup blocks deletion of untracked cloud voice IDs', async () => {
  const resp = await fetch(`${apiBaseUrl}/api/kaikou/audition/cleanup`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ cloudVoiceIds: ['voc_user_real_voice_01'] }),
  });
  assert.equal(resp.status, 403);
  const json = await resp.json();
  assert.equal(json.code, 'FORBIDDEN_VOICE_CLEANUP');
  assert.deepEqual(json.rejectedIds, ['voc_user_real_voice_01']);
});

test('F-12: explicit breeze-local narration fails cleanly instead of falling back to sine wave', async () => {
  const resp = await fetch(`${apiBaseUrl}/api/video-projects/proj_default/narrations`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      text: '测试本地引擎失败不回退蜂鸣',
      engine: 'breeze-local',
      mode: 'design',
    }),
  });
  assert.notEqual(resp.status, 201);
  assert.ok(resp.status >= 400);
});

test('F-03 & F-21: narration rejects non-audio asset and draft does not inject placeholder caption', async () => {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO assets (id, project_id, kind, name, mime_type, storage_key, sha256, size_bytes, width, height, duration_ms, status, created_at)
     VALUES (?, 'proj_default', 'portrait', 'p.png', 'image/png', 'projects/proj_default/assets/p.png', 'aaa', 100, 1080, 1920, NULL, 'ready', ?)`,
  ).run('ast_img_01', now);
  db.prepare(
    `INSERT INTO assets (id, project_id, kind, name, mime_type, storage_key, sha256, size_bytes, duration_ms, status, created_at)
     VALUES (?, 'proj_default', 'audio', 'short.wav', 'audio/wav', 'projects/proj_default/assets/short.wav', 'bbb', 1000, 1500, 'ready', ?)`,
  ).run('ast_aud_short', now);

  // F-03: using portrait image as audioAssetId must return 400
  const badNar = await fetch(`${apiBaseUrl}/api/video-projects/proj_default/narrations`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ audioAssetId: 'ast_img_01' }),
  });
  assert.equal(badNar.status, 400);
  assert.equal((await badNar.json()).code, 'INVALID_AUDIO_ASSET');

  // F-21: draft without captions must not inject placeholder caption
  const draftResp = await fetch(`${apiBaseUrl}/api/video-projects/proj_default/drafts`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      narrationAssetId: 'ast_aud_short',
      portraitAssetId: 'ast_img_01',
      layoutMode: 'full-avatar',
    }),
  });
  assert.equal(draftResp.status, 201);
  const draftJson = await draftResp.json();
  assert.deepEqual(draftJson.timeline.captions, []);

  // F-18: HeyGen direct generation with 1.5s clip must be blocked with 422
  const avResp = await fetch(
    `${apiBaseUrl}/api/video-projects/proj_default/drafts/${draftJson.draft.revision}/avatar-clips`,
    {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ channel: 'heygen-direct' }),
    },
  );
  assert.equal(avResp.status, 422);
  const avJson = await avResp.json();
  assert.equal(avJson.code, 'HEYGEN_PREFLIGHT_BLOCKED');
});

test('F-20: avatar profiles and saved voices can be reused across projects', async () => {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO projects (id, name, created_at) VALUES ('proj_second', 'Second Project', ?)`).run(now);
  db.prepare(
    `INSERT INTO avatar_profiles (id, project_id, name, primary_image_asset_id, look_asset_ids_json, status, is_default, created_at, updated_at)
     VALUES ('avp_shared_1', 'proj_default', 'Shared Host', 'ast_img_01', '[]', 'ready', 1, ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO saved_voices (id, project_id, name, scene_label, ref_asset_id, ref_text, created_at)
     VALUES ('voc_shared_1', 'proj_default', 'Shared Voice', 'default', 'ast_aud_short', 'hello', ?)`,
  ).run(now);

  const profilesResp = await fetch(`${apiBaseUrl}/api/avatar-profiles?projectId=proj_second`, {
    headers: authHeaders(),
  });
  assert.equal(profilesResp.status, 200);
  const profilesJson = await profilesResp.json();
  assert.ok(profilesJson.profiles.some((p) => p.id === 'avp_shared_1'));

  const voicesResp = await fetch(`${apiBaseUrl}/api/kaikou/voices?projectId=proj_second`, {
    headers: authHeaders(),
  });
  assert.equal(voicesResp.status, 200);
  const voicesJson = await voicesResp.json();
  assert.ok(voicesJson.voices.some((v) => v.id === 'voc_shared_1'));
});

test('A-13 & F-23: MCP rejects unknown session ID with 404 and unknown projectId in list_assets', async () => {
  const badPing = await fetch(`${apiBaseUrl}/mcp`, {
    method: 'POST',
    headers: authHeaders({ 'Mcp-Session-Id': 'dh_mcp_never_existed' }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(badPing.status, 404);

  const badDel = await fetch(`${apiBaseUrl}/mcp`, {
    method: 'DELETE',
    headers: authHeaders({ 'Mcp-Session-Id': 'dh_mcp_never_existed' }),
  });
  assert.equal(badDel.status, 404);

  const badProj = await fetch(`${apiBaseUrl}/mcp`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'workbench_list_assets', arguments: { projectId: 'proj_unknown_xyz' } },
    }),
  });
  assert.equal(badProj.status, 200);
  const badProjJson = await badProj.json();
  assert.equal(badProjJson.result?.isError, true);
});

test('D-02: expired render lease is rejected with 409 on heartbeat', async () => {
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO jobs (id, project_id, type, status, stage, progress, lease_token, lease_expires_at, created_at, updated_at)
     VALUES ('rnd_expired_1', 'proj_default', 'render', 'running', 'rendering', 0.5, 'lease_tok_1', ?, ?, ?)`,
  ).run(pastIso, now, now);

  const hb = await fetch(`${apiBaseUrl}/internal/render-jobs/rnd_expired_1/heartbeat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Worker-Token': config.workerToken,
    },
    body: JSON.stringify({
      workerId: 'w1',
      leaseToken: 'lease_tok_1',
      stage: 'rendering',
      progress: 0.6,
    }),
  });
  assert.equal(hb.status, 409);
});

test('K-04 & K-06: Env Doctor includes python_kaikou_dsp check and GET /api/heygen/avatars exists', async () => {
  const envResp = await fetch(`${apiBaseUrl}/api/system/env-check`, {
    headers: authHeaders(),
  });
  assert.equal(envResp.status, 200);
  const envJson = await envResp.json();
  assert.ok(envJson.items.some((item) => item.key === 'python_kaikou_dsp'));

  // Without HeyGen key configured, GET /api/heygen/avatars returns 400 unconfigured (not 404)
  const avResp = await fetch(`${apiBaseUrl}/api/heygen/avatars`, {
    headers: authHeaders(),
  });
  assert.equal(avResp.status, 400);
  const avJson = await avResp.json();
  assert.equal(avJson.errorCode, 'unconfigured');
});
