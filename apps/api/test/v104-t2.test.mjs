import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
  return { status: resp.status, data, text };
}

before(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhw-v104-t2-'));
  const rt = path.join(tempRoot, 'runtime');
  process.env.RUNTIME_ROOT = rt;
  process.env.DATA_DIR = path.join(rt, 'data');
  process.env.STORAGE_DIR = path.join(rt, 'storage');
  process.env.TEMP_DIR = path.join(rt, 'temp');
  process.env.BUNDLES_DIR = path.join(rt, 'bundles');
  process.env.BROWSERS_DIR = path.join(rt, 'browsers');
  process.env.LOGS_DIR = path.join(rt, 'logs');
  process.env.DISABLE_LOCAL_AUTH = 'false';
  process.env.DHW_SKIP_OPEN_FOLDER = '1';
  delete process.env.API_AUTH_TOKEN;
  delete process.env.WORKER_TOKEN;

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
  delete process.env.DHW_SKIP_OPEN_FOLDER;
  if (apiServer) {
    await new Promise((resolve) => apiServer.close(() => resolve()));
  }
  try {
    db?.close();
  } catch {
    // ignore
  }
  if (tempRoot && fs.existsSync(tempRoot)) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Windows may keep a transient WAL handle for a few ms
    }
  }
});

test('V-201: a stale upload URL cannot overwrite a ready asset', async () => {
  const created = await apiJson('/api/video-projects/proj_default/assets', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'portrait',
      name: 'face.png',
      mimeType: 'image/png',
    }),
  });
  assert.equal(created.status, 201, created.text);
  const toLocal = (url) => {
    const parsed = new URL(url);
    const base = new URL(apiBaseUrl);
    parsed.protocol = base.protocol;
    parsed.host = base.host;
    return parsed.toString();
  };
  const url1 = toLocal(created.data.uploadUrl);
  const again = await apiJson(
    `/api/video-projects/proj_default/assets/${created.data.assetId}/upload-url`,
    { method: 'POST' },
  );
  assert.equal(again.status, 200, again.text);
  const url2 = toLocal(again.data.uploadUrl);
  assert.notEqual(url1, url2);

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const putOk = await fetch(url2, { method: 'PUT', body: png });
  assert.equal(putOk.status, 200, await putOk.text());
  const done = await apiJson(
    `/api/video-projects/proj_default/assets/${created.data.assetId}/complete`,
    { method: 'POST' },
  );
  assert.equal(done.status, 200, done.text);
  assert.equal(done.data.asset.status, 'ready');

  const abs = path.join(config.storageDir, created.data.storageKey);
  const before = fs.readFileSync(abs);
  const stale = await fetch(url1, { method: 'PUT', body: Buffer.from('overwrite-ready-file') });
  const staleText = await stale.text();
  assert.equal(stale.status, 409, staleText);
  const staleBody = JSON.parse(staleText);
  assert.equal(staleBody.code, 'ASSET_ALREADY_READY');
  assert.match(staleBody.error, /已入库/);
  assert.equal(fs.readFileSync(abs).equals(before), true);
});

test('V-205: open-folder requires a real project resource and hides absolute paths', async () => {
  const missing = await apiJson('/api/workbench/open-folder', {
    method: 'POST',
    body: JSON.stringify({ projectId: 'proj_zzz_nope', target: 'assets' }),
  });
  assert.equal(missing.status, 404, missing.text);
  assert.equal(missing.data.code, 'PROJECT_NOT_FOUND');
  assert.equal(missing.data.path, undefined);
  assert.equal(missing.text.includes(config.storageDir), false);
  assert.equal(fs.existsSync(path.join(config.storageDir, 'projects', 'proj_zzz_nope')), false);

  const foreign = await apiJson('/api/workbench/open-folder', {
    method: 'POST',
    body: JSON.stringify({ projectId: 'proj_default', target: 'avatar-profiles' }),
  });
  assert.equal(foreign.status, 400, foreign.text);
  assert.equal(foreign.data.code, 'FOLDER_NOT_IN_PROJECT');
  assert.equal(foreign.text.includes(config.storageDir), false);

  const opened = await apiJson('/api/workbench/open-folder', {
    method: 'POST',
    body: JSON.stringify({ projectId: 'proj_default', target: 'assets' }),
  });
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.data.opened, true);
  assert.equal(opened.data.relativePath, 'projects/proj_default/assets');
  assert.equal(opened.data.path, undefined);
  assert.equal(opened.text.includes(config.storageDir), false);
  assert.doesNotMatch(opened.text, /\/home\/|\/tmp\/|[A-Za-z]:\\/);

  const openedNarrations = await apiJson('/api/workbench/open-folder', {
    method: 'POST',
    body: JSON.stringify({ projectId: 'proj_default', target: 'narrations' }),
  });
  assert.equal(openedNarrations.status, 200, openedNarrations.text);
  assert.equal(openedNarrations.data.opened, true);
  assert.equal(openedNarrations.data.relativePath, 'projects/proj_default/narrations');
  assert.doesNotMatch(openedNarrations.text, /\/home\/|\/tmp\/|[A-Za-z]:\\/);

  const outputs = await apiJson('/api/video-projects/proj_default/outputs');
  assert.equal(outputs.status, 200, outputs.text);
  assert.ok(Array.isArray(outputs.data.voiceClips));
  assert.equal(outputs.data.storageDirs.narrationsDir, 'projects/proj_default/narrations');
  assert.doesNotMatch(outputs.text, /\/home\/|\/tmp\/|[A-Za-z]:\\/);
});

test('V-204: SQLite errors and bad MCP limits stay out of the response', async () => {
  const { toPublicError } = await import('../dist/public-error.js');
  const pub = toPublicError(Object.assign(new Error('datatype mismatch'), { code: 'ERR_SQLITE_ERROR' }));
  assert.equal(pub.code, 'DATABASE_ERROR');
  assert.match(pub.error, /数据操作失败/);
  assert.doesNotMatch(pub.error, /datatype|SQLITE/i);

  const bad = await apiJson('/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'workbench_list_assets',
        arguments: { projectId: 'proj_default', limit: 'x' },
      },
    }),
  });
  assert.equal(bad.status, 200, bad.text);
  assert.equal(bad.data.result.isError, true);
  assert.match(bad.data.result.content[0].text, /INVALID_ARGUMENT/);
  assert.match(bad.data.result.content[0].text, /整数/);
  assert.doesNotMatch(bad.text, /datatype mismatch|SQLITE_/i);
});

test('V-206: smoke script authenticates and completes the first upload', async () => {
  const source = fs.readFileSync(path.join(repoRoot, 'scripts/smoke-test.mjs'), 'utf8');
  assert.match(source, /WORKBENCH_AUTH_TOKEN/);
  assert.match(source, /X-Workbench-Token/);

  const smokeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhw-smoke-'));
  const env = {
    ...process.env,
    RUNTIME_ROOT: smokeRoot,
    DATA_DIR: path.join(smokeRoot, 'data'),
    STORAGE_DIR: path.join(smokeRoot, 'storage'),
    TEMP_DIR: path.join(smokeRoot, 'temp'),
    SMOKE_STOP_AFTER: 'upload',
  };
  for (const key of [
    'API_AUTH_TOKEN',
    'WORKBENCH_AUTH_TOKEN',
    'BUNDLES_DIR',
    'BROWSERS_DIR',
    'LOGS_DIR',
    'DISABLE_LOCAL_AUTH',
    'DHW_SKIP_OPEN_FOLDER',
  ]) {
    delete env[key];
  }
  const child = spawn(process.execPath, [path.join(repoRoot, 'scripts/smoke-test.mjs')], {
    cwd: repoRoot,
    env,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`smoke timed out\n${stdout}\n${stderr}`));
    }, 90000);
    child.on('exit', (status) => {
      clearTimeout(timer);
      resolve(status);
    });
  });
  assert.equal(code, 0, `${stdout}\n${stderr}`);
  assert.match(stdout, /PASS first upload/);
  fs.rmSync(smokeRoot, { recursive: true, force: true });
});

test('V-209: MCP stdio keeps non-JSON-RPC 401 bodies off stdout', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        code: 'UNAUTHORIZED',
        error: 'Missing or invalid local authentication token',
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dhw-stdio-'));
  const child = spawn(process.execPath, [path.join(repoRoot, 'scripts/mcp-stdio-bridge.mjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      WORKBENCH_MCP_URL: `http://127.0.0.1:${port}/mcp`,
      WORKBENCH_AUTH_TOKEN: '',
      API_AUTH_TOKEN: '',
      RUNTIME_ROOT: emptyRoot,
    },
  });
  let stdout = '';
  let stderr = '';
  const line = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`stdio timed out\n${stdout}\n${stderr}`)), 8000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('\n')) {
        clearTimeout(timer);
        resolve(stdout.trim().split('\n')[0]);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
  });
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    })}\n`,
  );
  const firstLine = await line;
  const message = JSON.parse(firstLine);
  child.kill('SIGKILL');
  server.close();
  assert.equal(message.jsonrpc, '2.0');
  assert.equal(message.id, 1);
  assert.equal(typeof message.error, 'object');
  assert.match(message.error.message, /鉴权/);
  assert.doesNotMatch(stdout, /Missing or invalid|UNAUTHORIZED/);
  assert.match(stderr, /Missing or invalid local authentication token/);
  fs.rmSync(emptyRoot, { recursive: true, force: true });
});
