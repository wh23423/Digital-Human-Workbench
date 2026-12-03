import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

let tempRoot;
let apiServer;
let apiBaseUrl;
let stopMetricsCollector;

async function apiJson(urlPath, init = {}) {
  const resp = await fetch(`${apiBaseUrl}${urlPath}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await resp.text();
  return {
    status: resp.status,
    headers: resp.headers,
    data: text ? JSON.parse(text) : null,
  };
}

before(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-codex-mcp-test-'));
  process.env.RUNTIME_ROOT = tempRoot;
  process.env.DISABLE_LOCAL_AUTH = 'true';
  process.env.ALLOW_CUSTOM_PROVIDER_URLS = 'true';
  process.env.STORAGE_DIR = path.join(tempRoot, 'storage');
  process.env.DATA_DIR = path.join(tempRoot, 'data');
  process.env.TEMP_DIR = path.join(tempRoot, 'temp');
  process.env.BUNDLES_DIR = path.join(tempRoot, 'bundles');
  process.env.BROWSERS_DIR = path.join(tempRoot, 'browsers');
  process.env.LOGS_DIR = path.join(tempRoot, 'logs');
  process.env.BREEZE_DIR = path.join(tempRoot, 'breeze-tts');
  process.env.BREEZE_VENV_DIR = path.join(tempRoot, 'breeze-tts-venv');
  process.env.BREEZE_PYTHON = path.join(tempRoot, 'breeze-tts-venv', 'Scripts', 'python.exe');
  process.env.BREEZE_MODEL_DIR = path.join(tempRoot, 'models', 'Breeze-TTS-2');
  process.env.BREEZE_API_KEY = '';

  const { createApp } = await import('../dist/index.js');
  ({ stopMetricsCollector } = await import('../dist/metrics.js'));
  const app = createApp();
  apiServer = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = apiServer.address().port;
  apiBaseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  stopMetricsCollector?.();
  if (apiServer) {
    apiServer.closeAllConnections?.();
    await new Promise((resolve) => apiServer.close(() => resolve()));
  }
  if (tempRoot) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore sqlite handle on Windows
    }
  }
});

test('1. MCP Streamable HTTP negotiates Codex protocol versions, SSE GET, batch, notifications, and session lifecycle', async () => {
  for (const protoVersion of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    const init = await apiJson('/mcp', {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: protoVersion,
          capabilities: {},
          clientInfo: { name: 'codex-cli', version: '0.171.0' },
        },
      }),
    });
    assert.equal(init.status, 200);
    assert.equal(init.data.result.protocolVersion, protoVersion);
    const sid = init.headers.get('mcp-session-id');
    assert.ok(sid && sid.startsWith('dh_mcp_'), 'Expected Mcp-Session-Id header');

    // Notification without id -> 202 Accepted
    const notif = await fetch(`${apiBaseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sid,
        'MCP-Protocol-Version': protoVersion,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    });
    assert.equal(notif.status, 202);

    // DELETE session -> 204
    const del = await fetch(`${apiBaseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sid },
    });
    assert.equal(del.status, 204);
  }

  // GET /mcp with Accept: text/event-stream opens SSE stream
  const ac = new AbortController();
  const sseResp = await fetch(`${apiBaseUrl}/mcp`, {
    method: 'GET',
    headers: { Accept: 'text/event-stream' },
    signal: ac.signal,
  });
  assert.equal(sseResp.status, 200);
  assert.ok(
    (sseResp.headers.get('content-type') || '').includes('text/event-stream'),
    'Expected text/event-stream for SSE GET /mcp',
  );
  const reader = sseResp.body.getReader();
  const firstChunk = await reader.read();
  const chunkText = new TextDecoder().decode(firstChunk.value);
  assert.ok(chunkText.includes('connected'), `Unexpected SSE chunk: ${chunkText}`);
  ac.abort();

  // Batch JSON-RPC request: tools/list + prompts/list + resources/templates/list + ping
  const batch = await apiJson('/mcp', {
    method: 'POST',
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 10, method: 'ping' },
      { jsonrpc: '2.0', id: 11, method: 'prompts/list' },
      { jsonrpc: '2.0', id: 12, method: 'resources/templates/list' },
      { jsonrpc: '2.0', id: 13, method: 'tools/list' },
    ]),
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.data.length, 4);
  assert.deepEqual(batch.data[1].result, { prompts: [] });
  assert.deepEqual(batch.data[2].result, { resourceTemplates: [] });
  const tools = batch.data[3].result.tools;
  assert.ok(tools.length >= 13);
  for (const t of tools) {
    assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/, `Invalid OpenAI/Codex tool name: ${t.name}`);
    assert.equal(t.inputSchema.type, 'object');
  }

  // workbench_get_status reports breeze-api as default TTS engine
  const statusCall = await apiJson('/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'workbench_get_status', arguments: {} },
    }),
  });
  assert.equal(statusCall.status, 200);
  const statusPayload = JSON.parse(statusCall.data.result.content[0].text);
  assert.equal(statusPayload.ok, true);
  assert.equal(statusPayload.data.defaultTtsEngine, 'breeze-api');
  assert.ok(statusPayload.data.breezeCloud);
});

test('2. /api/mcp/info exposes Codex TOML, CLI command, and stdio bridge config', async () => {
  const info = await apiJson('/api/mcp/info');
  assert.equal(info.status, 200);
  assert.ok(info.data.codexConfigSnippet.includes('[mcp_servers.digital-human-workbench]'));
  assert.ok(info.data.codexCliCommand.includes('codex mcp add digital-human-workbench --url'));
  assert.ok(info.data.codexStdioConfigSnippet.includes('mcp-stdio-bridge.mjs'));
});

test('3. Stdio MCP bridge forwards initialize and tools/list cleanly for Codex stdio fallback', async () => {
  const bridgePath = path.join(repoRoot, 'scripts', 'mcp-stdio-bridge.mjs');
  const child = spawn(process.execPath, [bridgePath], {
    env: { ...process.env, WORKBENCH_MCP_URL: `${apiBaseUrl}/mcp` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const l of lines) {
      if (l.trim()) responses.push(JSON.parse(l));
    }
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-stdio', version: '1.0' } },
    })}\n`,
  );
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  child.stdin.end();

  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Bridge exited with code ${code}`));
    });
  });

  assert.equal(responses.length, 2);
  assert.equal(responses[0].result.protocolVersion, '2025-06-18');
  assert.ok(responses[1].result.tools.length >= 13);
});

test('4. Breeze local deploy preflight & status endpoints return performance requirements and hardware checks', async () => {
  const pf = await apiJson('/api/breeze/deploy/preflight');
  assert.equal(pf.status, 200);
  assert.equal(pf.data.requirements.minVramGb, 12);
  assert.equal(pf.data.requirements.eagerVramGb, 7.7);
  assert.equal(pf.data.requirements.minDiskGb, 20);
  assert.ok(Array.isArray(pf.data.checks) && pf.data.checks.length >= 4);
  assert.equal(pf.data.existing.installed, false);
  assert.ok(['hf-mirror', 'official'].includes(pf.data.network.recommendedMirror));

  const st = await apiJson('/api/breeze/deploy/status');
  assert.equal(st.status, 200);
  assert.equal(st.data.status, 'idle');
  assert.equal(st.data.steps.length, 6);
});
