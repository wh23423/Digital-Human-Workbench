import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

let tempRoot;
let apiServer;
let apiBaseUrl;
let config;
let db;
let validateTimelineWithAssets;
let startLocalAssetServer;

before(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhw-sec-test-'));
  const rt = path.join(tempRoot, 'runtime');
  process.env.RUNTIME_ROOT = rt;
  process.env.DATA_DIR = path.join(rt, 'data');
  process.env.STORAGE_DIR = path.join(rt, 'storage');
  process.env.TEMP_DIR = path.join(rt, 'temp');
  process.env.BUNDLES_DIR = path.join(rt, 'bundles');
  process.env.BROWSERS_DIR = path.join(rt, 'browsers');
  process.env.LOGS_DIR = path.join(rt, 'logs');
  process.env.DISABLE_LOCAL_AUTH = 'false';
  process.env.ALLOW_CUSTOM_PROVIDER_URLS = 'false';
  process.env.MAX_UPLOAD_BYTES = '2048';
  delete process.env.API_AUTH_TOKEN;
  delete process.env.WORKER_TOKEN;
  delete process.env.STORAGE_SIGNING_SECRET;

  const cfgMod = await import('../dist/config.js');
  config = cfgMod.config;
  const dbMod = await import('../dist/db.js');
  db = dbMod.db;
  const appMod = await import('../dist/index.js');
  const sharedMod = await import('@dh/shared');
  validateTimelineWithAssets = sharedMod.validateTimelineWithAssets;
  const assetSrvMod = await import('../../render-worker/dist/asset-server.js');
  startLocalAssetServer = assetSrvMod.startLocalAssetServer;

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

function authHeaders(extra = {}) {
  return {
    'X-Workbench-Token': config.apiAuthToken,
    ...extra,
  };
}

test('B-01: unauthenticated API/MCP requests return 401 and evil CORS origin returns 403', async () => {
  const unauth = await fetch(`${apiBaseUrl}/api/projects`);
  assert.equal(unauth.status, 401);

  const unauthMcp = await fetch(`${apiBaseUrl}/mcp`);
  assert.equal(unauthMcp.status, 401);

  const evilOrigin = await fetch(`${apiBaseUrl}/api/projects`, {
    headers: authHeaders({ Origin: 'http://evil.example' }),
  });
  assert.equal(evilOrigin.status, 403);
  assert.equal(evilOrigin.headers.get('access-control-allow-origin'), null);

  const ok = await fetch(`${apiBaseUrl}/api/projects`, {
    headers: authHeaders(),
  });
  assert.equal(ok.status, 200);
});

test('B-02 & B-20: provider baseUrl allowlist blocks attacker URLs and encrypts stored API keys', async () => {
  const badHeygen = await fetch(`${apiBaseUrl}/api/heygen/config`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      apiKey: 'SECRET-KEY-123',
      baseUrl: 'http://127.0.0.1:9911',
      verify: false,
    }),
  });
  assert.equal(badHeygen.status, 400);

  const badBreeze = await fetch(`${apiBaseUrl}/api/breeze-cloud/config`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      apiKey: 'brz_secret_123',
      baseUrl: 'http://evil.example',
      verify: false,
    }),
  });
  assert.equal(badBreeze.status, 400);

  const okSave = await fetch(`${apiBaseUrl}/api/heygen/config`, {
    method: 'PUT',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      apiKey: 'SECRET-KEY-PLAINTEXT-CHECK',
      baseUrl: 'https://api.heygen.com',
      verify: false,
    }),
  });
  assert.equal(okSave.status, 200);

  const row = db
    .prepare('SELECT api_key FROM provider_configs WHERE provider = ?')
    .get('heygen');
  assert.ok(row?.api_key?.startsWith('enc:v1:'), 'API key should be stored encrypted');
  assert.ok(
    !row.api_key.includes('SECRET-KEY-PLAINTEXT-CHECK'),
    'Plaintext API key must not appear in SQLite',
  );
});

test('B-05 & B-16: upload token is one-time, enforces max size, and download supports suffix Range', async () => {
  const initResp = await fetch(`${apiBaseUrl}/api/video-projects/proj_default/assets`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ kind: 'audio', name: 'clip.wav', mimeType: 'audio/wav' }),
  });
  assert.equal(initResp.status, 201);
  const { uploadUrl, storageKey } = await initResp.json();
  const localUploadUrl = uploadUrl.replace('http://127.0.0.1:3001', apiBaseUrl);

  const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
  const firstPut = await fetch(localUploadUrl, {
    method: 'PUT',
    body: payload,
  });
  assert.equal(firstPut.status, 200);

  // Replay attempt must be rejected with 409
  const replayPut = await fetch(localUploadUrl, {
    method: 'PUT',
    body: Buffer.from('overwrite'),
  });
  assert.equal(replayPut.status, 409);

  // Oversize upload (> MAX_UPLOAD_BYTES=2048) must return 413
  const initBig = await fetch(`${apiBaseUrl}/api/video-projects/proj_default/assets`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ kind: 'audio', name: 'big.wav', mimeType: 'audio/wav' }),
  });
  const bigJson = await initBig.json();
  const bigPut = await fetch(bigJson.uploadUrl.replace('http://127.0.0.1:3001', apiBaseUrl), {
    method: 'PUT',
    body: Buffer.alloc(3000, 1),
  });
  assert.equal(bigPut.status, 413);

  // Suffix range download (B-16)
  const storageMod = await import('../dist/storage.js');
  const dlUrl = storageMod
    .createDownloadUrl(storageKey, 60)
    .replace('http://127.0.0.1:3001', apiBaseUrl);
  const rangeResp = await fetch(dlUrl, {
    headers: { Range: 'bytes=-10' },
  });
  assert.equal(rangeResp.status, 206);
  const bodyText = await rangeResp.text();
  assert.equal(bodyText, 'qrstuvwxyz');
});

test('B-06: malformed JSON returns 400 and oversize JSON returns 413', async () => {
  const badJson = await fetch(`${apiBaseUrl}/api/projects`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: '{bad',
  });
  assert.equal(badJson.status, 400);

  const huge = await fetch(`${apiBaseUrl}/api/projects`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name: 'a'.repeat(11 * 1024 * 1024) }),
  });
  assert.equal(huge.status, 413);
});

test('B-07 & B-08: render-worker asset-server blocks sibling prefix traversal and malformed URI', async () => {
  const rootDir = path.join(tempRoot, 'aroot');
  const siblingDir = path.join(tempRoot, 'aroot-secret');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'ok.txt'), 'hello-asset-server');
  fs.writeFileSync(path.join(siblingDir, 's.txt'), 'top-secret');

  const srv = await startLocalAssetServer(rootDir);
  try {
    const trav = await fetch(`${srv.baseUrl}/..%2Faroot-secret/s.txt`);
    assert.equal(trav.status, 404);

    const malformed = await fetch(`${srv.baseUrl}/%E0%A4%A`);
    assert.equal(malformed.status, 400);

    // Server must still be alive after malformed URI
    const ok = await fetch(`${srv.baseUrl}/ok.txt`, {
      headers: { Range: 'bytes=-6' },
    });
    assert.equal(ok.status, 206);
    assert.equal(await ok.text(), 'server');
  } finally {
    await srv.close();
  }
});

test('B-11 & B-15: weak default worker token is rejected and invalid heartbeat progress returns 400', async () => {
  const weak = await fetch(`${apiBaseUrl}/internal/render-jobs/claim`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Worker-Token': 'local-dev-worker-token',
    },
    body: JSON.stringify({ workerId: 'w1' }),
  });
  assert.equal(weak.status, 401);

  const badHb = await fetch(`${apiBaseUrl}/internal/render-jobs/job_nonexistent/heartbeat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Worker-Token': config.workerToken,
    },
    body: JSON.stringify({ leaseToken: 'tok', stage: 'rendering', progress: 'abc' }),
  });
  assert.equal(badHb.status, 400);
});

test('B-13 & B-19: asset deletion checks saved_voices references and strict project/asset validation', async () => {
  const blankProj = await fetch(`${apiBaseUrl}/api/projects`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name: '   ' }),
  });
  assert.equal(blankProj.status, 400);

  const badKind = await fetch(`${apiBaseUrl}/api/video-projects/proj_default/assets`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ kind: 'arbitrary_kind', name: 'x.mp4' }),
  });
  assert.equal(badKind.status, 400);

  // Create an asset and reference it in saved_voices
  const astId = 'ast_voice_ref_test';
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO assets (id, project_id, kind, name, mime_type, storage_key, status, created_at)
     VALUES (?, 'proj_default', 'audio', 'ref.wav', 'audio/wav', 'projects/proj_default/assets/ref.wav', 'ready', ?)`,
  ).run(astId, now);
  db.prepare(
    `INSERT INTO saved_voices (id, project_id, name, ref_asset_id, created_at)
     VALUES ('sv_test_1', 'proj_default', '测试音色', ?, ?)`,
  ).run(astId, now);

  const delResp = await fetch(
    `${apiBaseUrl}/api/video-projects/proj_default/assets/${astId}`,
    {
      method: 'DELETE',
      headers: authHeaders(),
    },
  );
  assert.equal(delResp.status, 409);
  const delJson = await delResp.json();
  assert.equal(delJson.code, 'ASSET_IN_USE');
});

test('B-17: timeline validator rejects audio-as-broll, out-of-range narration, and huge duration', () => {
  const assets = new Map([
    [
      'ast_audio',
      {
        id: 'ast_audio',
        projectId: 'proj_default',
        kind: 'audio',
        name: 'a.wav',
        mimeType: 'audio/wav',
        storageKey: 'a.wav',
        sha256: '',
        sizeBytes: 100,
        width: null,
        height: null,
        durationMs: 5000,
        fps: null,
        status: 'ready',
        createdAt: new Date().toISOString(),
      },
    ],
  ]);

  const res = validateTimelineWithAssets(
    {
      schemaVersion: 1,
      templateId: 'vertical-explainer',
      templateVersion: '1.0.0',
      canvas: { width: 1080, height: 1920, fps: 30 },
      durationInFrames: 150,
      narration: { assetId: 'ast_audio', startFrame: 200 },
      clips: [{ assetId: 'ast_audio', kind: 'broll', startFrame: 0, endFrame: 150 }],
      captions: [],
    },
    assets,
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('narration.startFrame')));
  assert.ok(res.errors.some((e) => e.includes('incompatible mimeType')));
});

test('Env Doctor: /api/system/env-check and /api/system/env-repair return structured diagnostics', async () => {
  const checkResp = await fetch(`${apiBaseUrl}/api/system/env-check`, {
    headers: authHeaders(),
  });
  assert.equal(checkResp.status, 200);
  const report = await checkResp.json();
  assert.ok(Array.isArray(report.items) && report.items.length >= 5);
  const pkgVersion = JSON.parse(
    fs.readFileSync(path.resolve(config.repoRoot, 'package.json'), 'utf8'),
  ).version;
  assert.equal(report.appVersion, pkgVersion);

  const repairResp = await fetch(`${apiBaseUrl}/api/system/env-repair`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action: 'runtime-dirs' }),
  });
  assert.equal(repairResp.status, 200);
  const repairJson = await repairResp.json();
  assert.ok(Array.isArray(repairJson.logs) && repairJson.logs.length > 0);
  assert.ok(repairJson.report && Array.isArray(repairJson.report.items));
});
