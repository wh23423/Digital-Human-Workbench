import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let tempRoot;
let mockServer;
let mockBaseUrl;
let apiServer;
let apiBaseUrl;
let db;
let portraitPngPath;
let narrationWavPath;
let mockAvatarMp4Path;

const mockState = {
  // 'wallet' | 'subscription' | 'usage_based' | 'read_only' | 'expired'
  // | 'invalid_401' | 'forbidden_403' | 'zero_wallet' | 'zero_subscription'
  // | 'rate_limit_429' | 'upstream_500' | 'free_low_credits' | 'usage_over_cap'
  accountMode: 'wallet',
  // 'ok' | 'submit_402' | 'submit_401' | 'poll_fail' | 'poll_timeout'
  videoMode: 'ok',
  meRawOverride: null,
  keyRawOverride: null,
  assetsRawOverride: null,
  submitRawOverride: null,
  pollRawOverride: null,
  meDelayMs: 0,
  submitDelayMs: 0,
  assetsFail429Count: 0,
  submitFail429Count: 0,
  pollFail429Count: 0,
  failRetryAfterSec: '0',
  pollCallsForVideo: new Map(),
  requests: [],
  assetSeq: 0,
  videoSeq: 0,
};

function resetMockCounters() {
  mockState.requests = [];
  mockState.pollCallsForVideo.clear();
  mockState.meDelayMs = 0;
  mockState.submitDelayMs = 0;
  mockState.assetsFail429Count = 0;
  mockState.submitFail429Count = 0;
  mockState.pollFail429Count = 0;
  mockState.failRetryAfterSec = '0';
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'X-HeyGen-Request-Id': 'req_mock_12345',
    ...headers,
  });
  res.end(payload);
}

async function createMockHeyGenServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const rawBody = await readRawBody(req);
    const apiKey = req.headers['x-api-key'];

    mockState.requests.push({
      method: req.method,
      path: pathname,
      apiKey: typeof apiKey === 'string' ? apiKey : '',
      contentType: req.headers['content-type'] || '',
      bodyText:
        req.headers['content-type']?.includes('application/json')
          ? rawBody.toString('utf8')
          : `<binary ${rawBody.length} bytes>`,
      bodyBytes: rawBody,
    });

    if (pathname.startsWith('/cdn/videos/')) {
      const mp4 = fs.readFileSync(mockAvatarMp4Path);
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(mp4.length),
      });
      res.end(mp4);
      return;
    }

    if (!apiKey || apiKey === 'invalid_key') {
      sendJson(res, 401, {
        error: {
          code: 'unauthorized',
          message: 'Invalid API key',
          request_id: 'req_unauth_401',
        },
      });
      return;
    }

    if (pathname === '/v3/users/me' && req.method === 'GET') {
      if (mockState.meDelayMs > 0) {
        await new Promise((r) => setTimeout(r, mockState.meDelayMs));
      }
      if (mockState.meRawOverride) {
        const ov = mockState.meRawOverride;
        res.writeHead(ov.statusCode ?? 200, {
          'Content-Type': ov.contentType ?? 'application/json',
          'X-HeyGen-Request-Id': 'req_mock_ov_me',
        });
        res.end(ov.body);
        return;
      }
      switch (mockState.accountMode) {
        case 'invalid_401':
          sendJson(res, 401, {
            error: {
              code: 'invalid_api_key',
              message: 'API key rejected by upstream',
              request_id: 'req_401',
            },
          });
          return;
        case 'forbidden_403':
          sendJson(res, 403, {
            error: {
              code: 'forbidden',
              message: 'Access denied for workspace',
              request_id: 'req_403',
            },
          });
          return;
        case 'rate_limit_429':
          sendJson(
            res,
            429,
            {
              error: {
                code: 'rate_limit_exceeded',
                message: 'Too many requests',
                request_id: 'req_429',
              },
            },
            { 'Retry-After': '7' },
          );
          return;
        case 'upstream_500':
          sendJson(res, 500, {
            error: {
              code: 'internal_error',
              message: 'Upstream temporary outage',
              request_id: 'req_500',
            },
          });
          return;
        case 'subscription':
          sendJson(res, 200, {
            data: {
              username: 'sub_creator',
              email: 'creator@example.com',
              first_name: 'Alice',
              last_name: 'Chen',
              billing_type: 'subscription',
              wallet: null,
              subscription: {
                plan: 'creator',
                credits: {
                  premium_credits: { remaining: 120, resets_at: 1796169600 },
                  add_on_credits: { remaining: 30 },
                },
              },
              usage_based: null,
            },
          });
          return;
        case 'free_low_credits':
          sendJson(res, 200, {
            data: {
              username: 'free_user',
              email: 'free@example.com',
              billing_type: 'subscription',
              wallet: null,
              subscription: {
                plan: 'free',
                credits: {
                  premium_credits: { remaining: 25, resets_at: 1796169600 },
                  add_on_credits: { remaining: 0 },
                },
              },
              usage_based: null,
            },
          });
          return;
        case 'zero_subscription':
          sendJson(res, 200, {
            data: {
              username: 'empty_sub',
              email: 'empty_sub@example.com',
              billing_type: 'subscription',
              wallet: null,
              subscription: {
                plan: 'starter',
                credits: {
                  premium_credits: { remaining: 0, resets_at: 1796169600 },
                  add_on_credits: { remaining: 0 },
                },
              },
              usage_based: null,
            },
          });
          return;
        case 'usage_based':
          sendJson(res, 200, {
            data: {
              username: 'enterprise_usage',
              email: 'ent@example.com',
              billing_type: 'usage_based',
              wallet: null,
              subscription: null,
              usage_based: {
                spending_current_usd: 15.5,
                spending_cap_usd: 100.0,
              },
            },
          });
          return;
        case 'usage_over_cap':
          sendJson(res, 200, {
            data: {
              username: 'capped_usage',
              email: 'capped@example.com',
              billing_type: 'usage_based',
              wallet: null,
              subscription: null,
              usage_based: {
                spending_current_usd: 100.0,
                spending_cap_usd: 100.0,
              },
            },
          });
          return;
        case 'zero_wallet':
          sendJson(res, 200, {
            data: {
              username: 'empty_wallet',
              email: 'empty_wallet@example.com',
              billing_type: 'wallet',
              wallet: {
                remaining_balance: 0,
                currency: 'usd',
              },
              subscription: null,
              usage_based: null,
            },
          });
          return;
        case 'low_wallet':
          sendJson(res, 200, {
            data: {
              username: 'low_wallet',
              email: 'low_wallet@example.com',
              billing_type: 'wallet',
              wallet: {
                remaining_balance: 0.1,
                currency: 'usd',
              },
              subscription: null,
              usage_based: null,
            },
          });
          return;
        default:
          sendJson(res, 200, {
            data: {
              username: 'wallet_pro',
              email: 'wallet@example.com',
              first_name: 'Bob',
              last_name: 'Lin',
              billing_type: 'wallet',
              wallet: {
                remaining_balance: 12.5,
                currency: 'usd',
                auto_reload: {
                  enabled: true,
                  threshold_usd: 5.0,
                  amount_usd: 20.0,
                },
              },
              subscription: null,
              usage_based: null,
            },
          });
          return;
      }
    }

    if (pathname === '/v3/api_keys/self' && req.method === 'GET') {
      if (mockState.keyRawOverride) {
        const ov = mockState.keyRawOverride;
        res.writeHead(ov.statusCode ?? 200, {
          'Content-Type': ov.contentType ?? 'application/json',
          'X-HeyGen-Request-Id': 'req_mock_ov_key',
        });
        res.end(ov.body);
        return;
      }
      if (mockState.accountMode === 'invalid_401') {
        sendJson(res, 401, {
          error: { code: 'invalid_api_key', message: 'Invalid token' },
        });
        return;
      }
      if (mockState.accountMode === 'forbidden_403') {
        sendJson(res, 403, {
          error: { code: 'forbidden', message: 'Forbidden' },
        });
        return;
      }
      if (mockState.accountMode === 'rate_limit_429') {
        sendJson(
          res,
          429,
          { error: { code: 'rate_limit_exceeded', message: 'Too many requests' } },
          { 'Retry-After': '7' },
        );
        return;
      }
      if (mockState.accountMode === 'upstream_500') {
        sendJson(res, 500, {
          error: { code: 'internal_error', message: 'Server error' },
        });
        return;
      }
      if (mockState.accountMode === 'read_only') {
        sendJson(res, 200, {
          data: {
            name: 'ReadOnly Key',
            scope_mode: 'read_only',
            scopes: ['users:read', 'videos:read'],
            expires_at: null,
          },
        });
        return;
      }
      if (mockState.accountMode === 'expired') {
        sendJson(res, 200, {
          data: {
            name: 'Expired Key',
            scope_mode: 'full',
            scopes: ['*'],
            expires_at: '2020-01-01T00:00:00Z',
          },
        });
        return;
      }
      sendJson(res, 200, {
        data: {
          name: 'Workbench Full Key',
          scope_mode: 'full',
          scopes: ['assets:write', 'videos:write', 'users:read'],
          expires_at: null,
        },
      });
      return;
    }

    if (pathname === '/v3/assets' && req.method === 'POST') {
      if (mockState.assetsFail429Count > 0) {
        mockState.assetsFail429Count -= 1;
        sendJson(
          res,
          429,
          {
            error: {
              code: 'rate_limit_exceeded',
              message: 'Too many asset upload requests',
              request_id: 'req_assets_429',
            },
          },
          { 'Retry-After': String(mockState.failRetryAfterSec ?? '0') },
        );
        return;
      }
      if (mockState.assetsRawOverride) {
        const ov = mockState.assetsRawOverride;
        res.writeHead(ov.statusCode ?? 200, {
          'Content-Type': ov.contentType ?? 'text/plain',
          'X-HeyGen-Request-Id': 'req_mock_ov_assets',
        });
        res.end(ov.body);
        return;
      }
      const contentType = String(req.headers['content-type'] || '');
      assert.match(contentType, /^multipart\/form-data;\s*boundary=/i);
      const bodyStr = rawBody.toString('latin1');
      assert.match(bodyStr, /name="file"/);
      assert.ok(rawBody.length > 100, 'Uploaded asset payload should be non-empty');

      mockState.assetSeq += 1;
      const assetId = `hg_asset_${mockState.assetSeq}`;
      sendJson(res, 200, {
        data: {
          asset_id: assetId,
          url: `${mockBaseUrl}/cdn/assets/${assetId}`,
          mime_type: bodyStr.includes('.wav') ? 'audio/wav' : 'image/png',
          size_bytes: rawBody.length,
        },
      });
      return;
    }

    if (pathname === '/v3/models/avatars' && req.method === 'POST') {
      if (mockState.submitDelayMs > 0) {
        await new Promise((r) => setTimeout(r, mockState.submitDelayMs));
      }
      if (mockState.submitFail429Count > 0) {
        mockState.submitFail429Count -= 1;
        sendJson(
          res,
          429,
          {
            error: {
              code: 'rate_limit_exceeded',
              message: 'Too many avatar submit requests',
              request_id: 'req_submit_429',
            },
          },
          { 'Retry-After': String(mockState.failRetryAfterSec ?? '0') },
        );
        return;
      }
      if (mockState.submitRawOverride) {
        const ov = mockState.submitRawOverride;
        res.writeHead(ov.statusCode ?? 202, {
          'Content-Type': ov.contentType ?? 'text/plain',
          'X-HeyGen-Request-Id': 'req_mock_ov_submit',
        });
        res.end(ov.body);
        return;
      }
      if (mockState.videoMode === 'submit_401') {
        sendJson(res, 401, {
          error: {
            code: 'unauthorized',
            message: 'Invalid API key on avatar generation',
            request_id: 'req_submit_401',
          },
        });
        return;
      }
      if (mockState.videoMode === 'submit_402') {
        sendJson(res, 402, {
          error: {
            code: 'insufficient_credit',
            message: 'Your account has 5 credits but this video requires 30 credits.',
            doc_url: 'https://developers.heygen.com/docs/error-codes#insufficient-credit',
            request_id: 'req_submit_402',
          },
        });
        return;
      }

      mockState.videoSeq += 1;
      const videoId = `hg_video_${mockState.videoSeq}`;
      mockState.pollCallsForVideo.set(videoId, 0);
      sendJson(res, 202, {
        error: null,
        data: { video_id: videoId },
      });
      return;
    }

    const videoMatch = pathname.match(/^\/v3\/videos\/([^/]+)$/);
    if (videoMatch && req.method === 'GET') {
      if (mockState.pollFail429Count > 0) {
        mockState.pollFail429Count -= 1;
        sendJson(
          res,
          429,
          {
            error: {
              code: 'rate_limit_exceeded',
              message: 'Too many poll requests',
              request_id: 'req_poll_429',
            },
          },
          { 'Retry-After': String(mockState.failRetryAfterSec ?? '0') },
        );
        return;
      }
      if (mockState.pollRawOverride) {
        const ov = mockState.pollRawOverride;
        res.writeHead(ov.statusCode ?? 200, {
          'Content-Type': ov.contentType ?? 'text/plain',
          'X-HeyGen-Request-Id': 'req_mock_ov_poll',
        });
        res.end(ov.body);
        return;
      }
      const videoId = decodeURIComponent(videoMatch[1]);
      const count = (mockState.pollCallsForVideo.get(videoId) || 0) + 1;
      mockState.pollCallsForVideo.set(videoId, count);

      if (mockState.videoMode === 'poll_timeout') {
        sendJson(res, 200, {
          data: {
            id: videoId,
            status: 'processing',
          },
        });
        return;
      }

      if (mockState.videoMode === 'poll_fail') {
        sendJson(res, 200, {
          data: {
            id: videoId,
            status: 'failed',
            failure_code: 'audio_processing_error',
            failure_message: 'Mock upstream render failure',
          },
        });
        return;
      }

      if (count === 1) {
        sendJson(res, 200, { data: { id: videoId, status: 'pending' } });
        return;
      }
      if (count === 2) {
        sendJson(res, 200, { data: { id: videoId, status: 'processing' } });
        return;
      }
      sendJson(res, 200, {
        data: {
          id: videoId,
          status: 'completed',
          video_url: `${mockBaseUrl}/cdn/videos/${videoId}.mp4`,
          duration: 3.0,
          failure_code: null,
          failure_message: null,
        },
      });
      return;
    }

    sendJson(res, 404, {
      error: { code: 'not_found', message: `Unhandled mock route: ${req.method} ${pathname}` },
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiFetch(pathname, init = {}) {
  const resp = await fetch(`${apiBaseUrl}${pathname}`, {
    ...init,
    headers: {
      ...(init.body && !(init.body instanceof Buffer) && typeof init.body === 'string'
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(init.headers || {}),
    },
  });
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: resp.status, ok: resp.ok, body: json, rawText: text };
}

async function uploadMediaAsset(projectId, kind, name, mimeType, filePath) {
  const initResp = await apiFetch(`/api/video-projects/${projectId}/assets`, {
    method: 'POST',
    body: JSON.stringify({ kind, name, mimeType }),
  });
  assert.equal(initResp.status, 201, `Init asset failed: ${initResp.rawText}`);

  const uploadPath = new URL(initResp.body.uploadUrl).pathname;
  const bytes = fs.readFileSync(filePath);
  const putResp = await fetch(`${apiBaseUrl}${uploadPath}`, {
    method: 'PUT',
    body: bytes,
  });
  assert.equal(putResp.status, 200, 'Upload PUT failed');

  const completeResp = await apiFetch(
    `/api/video-projects/${projectId}/assets/${initResp.body.assetId}/complete`,
    { method: 'POST', body: '{}' },
  );
  assert.equal(completeResp.status, 200, `Complete asset failed: ${completeResp.rawText}`);
  return completeResp.body.asset;
}

before(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-heygen-test-'));
  for (const sub of ['runtime', 'storage', 'data', 'temp', 'bundles', 'browsers', 'logs', 'fixtures']) {
    fs.mkdirSync(path.join(tempRoot, sub), { recursive: true });
  }

  portraitPngPath = path.join(tempRoot, 'fixtures', 'portrait.png');
  narrationWavPath = path.join(tempRoot, 'fixtures', 'narration.wav');
  mockAvatarMp4Path = path.join(tempRoot, 'fixtures', 'mock_avatar.mp4');

  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=#0f2942:s=1080x1920:d=1',
    '-frames:v',
    '1',
    portraitPngPath,
  ]);

  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=220:duration=3',
    '-acodec',
    'pcm_s16le',
    '-ar',
    '44100',
    '-ac',
    '1',
    narrationWavPath,
  ]);

  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=#0ea5e9:s=1080x1920:r=30:d=3',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-an',
    mockAvatarMp4Path,
  ]);

  const mock = await createMockHeyGenServer();
  mockServer = mock.server;
  mockBaseUrl = mock.baseUrl;

  process.env.RUNTIME_ROOT = path.join(tempRoot, 'runtime');
  process.env.DISABLE_LOCAL_AUTH = 'true';
  process.env.ALLOW_CUSTOM_PROVIDER_URLS = 'true';
  process.env.STORAGE_DIR = path.join(tempRoot, 'storage');
  process.env.DATA_DIR = path.join(tempRoot, 'data');
  process.env.TEMP_DIR = path.join(tempRoot, 'temp');
  process.env.BUNDLES_DIR = path.join(tempRoot, 'bundles');
  process.env.BROWSERS_DIR = path.join(tempRoot, 'browsers');
  process.env.LOGS_DIR = path.join(tempRoot, 'logs');
  process.env.HEYGEN_API_KEY = '';
  process.env.HEYGEN_API_BASE = mockBaseUrl;
  process.env.HEYGEN_POLL_INTERVAL_MS = '15';
  process.env.HEYGEN_TIMEOUT_MS = '250';
  process.env.FAL_KEY = '';
  process.env.AGENT_API_KEY = '';

  const [{ createApp }, dbMod] = await Promise.all([
    import('../dist/index.js'),
    import('../dist/db.js'),
  ]);
  db = dbMod.db;

  const app = createApp();
  apiServer = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const addr = apiServer.address();
  apiBaseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (apiServer) {
    await new Promise((resolve) => apiServer.close(resolve));
  }
  if (mockServer) {
    await new Promise((resolve) => mockServer.close(resolve));
  }
  if (db && typeof db.close === 'function') {
    db.close();
  }
  if (tempRoot && fs.existsSync(tempRoot)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('1. Unconfigured initial status returns explicit unconfigured state', async () => {
  const res = await apiFetch('/api/heygen/status');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'unconfigured');
  assert.equal(res.body.loggedIn, false);
  assert.equal(res.body.readyToGenerate, false);
  assert.equal(res.body.config.configured, false);
  assert.equal(res.body.config.source, 'none');
  assert.equal(res.body.config.maskedApiKey, '');
});

test('2. PUT /api/heygen/config validates initial key, empty key, and baseUrl protocol', async () => {
  const missingKey = await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({ defaultModel: 'heygen-avatar-6' }),
  });
  assert.equal(missingKey.status, 400);
  assert.equal(typeof missingKey.body.error, 'string');

  const emptyKey = await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({ apiKey: '   ' }),
  });
  assert.equal(emptyKey.status, 400);
  assert.equal(typeof emptyKey.body.error, 'string');

  const badUrl = await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_test_secret_1234',
      baseUrl: 'ftp://invalid-heygen.example.com',
    }),
  });
  assert.equal(badUrl.status, 400);
  assert.equal(typeof badUrl.body.error, 'string');
});

test('3. Save/update config persists in SQLite, masks key, and preserves key on partial update', async () => {
  const secretKey = 'hg_live_super_secret_9876';
  mockState.accountMode = 'wallet';

  const saveRes = await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: secretKey,
      baseUrl: mockBaseUrl,
      defaultModel: 'heygen-avatar-6-turbo',
      defaultResolution: '1080p',
      verify: true,
    }),
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.saved, true);
  assert.equal(saveRes.body.verified, true);
  assert.equal(saveRes.body.status.status, 'authenticated');
  assert.equal(saveRes.body.status.loggedIn, true);
  assert.equal(saveRes.body.status.readyToGenerate, true);
  assert.equal(saveRes.body.status.config.configured, true);
  assert.equal(saveRes.body.status.config.source, 'database');
  assert.equal(saveRes.body.status.config.maskedApiKey, 'hg_l••••9876');
  assert.equal(saveRes.body.status.account.billingType, 'wallet');
  assert.equal(saveRes.body.status.account.walletBalanceUsd, 12.5);
  assert.equal(saveRes.body.status.account.walletCurrency, 'usd');
  assert.ok(!saveRes.rawText.includes(secretKey), 'Raw API key must never appear in response JSON');

  const dbRow = db
    .prepare("SELECT * FROM provider_configs WHERE provider = 'heygen'")
    .get();
  assert.ok(dbRow);
  assert.ok(dbRow.api_key.startsWith('enc:v1:'), 'API key should be stored encrypted in SQLite');
  assert.ok(!dbRow.api_key.includes(secretKey), 'Plaintext API key must not be stored in SQLite');
  assert.equal(dbRow.base_url, mockBaseUrl);

  // Update model & resolution without re-entering apiKey
  const partialRes = await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      defaultModel: 'heygen-avatar-6',
      defaultResolution: '2k',
      verify: false,
    }),
  });
  assert.equal(partialRes.status, 200);
  assert.equal(partialRes.body.saved, true);
  assert.equal(partialRes.body.verified, false);
  assert.equal(partialRes.body.status.config.maskedApiKey, 'hg_l••••9876');
  assert.equal(partialRes.body.status.config.defaultModel, 'heygen-avatar-6');
  assert.equal(partialRes.body.status.config.defaultResolution, '2k');
  assert.ok(!partialRes.rawText.includes(secretKey));

  const statusRes = await apiFetch('/api/heygen/status');
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.config.defaultModel, 'heygen-avatar-6');
  assert.equal(statusRes.body.config.defaultResolution, '2k');
  assert.equal(statusRes.body.status, 'authenticated');
});

test('4. POST /api/heygen/verify & GET /api/heygen/status cover official v3 schemas and all auth/error states', async () => {
  // Verify override without persisting
  mockState.accountMode = 'subscription';
  const overrideKey = 'hg_override_temp_4321';
  const subRes = await apiFetch('/api/heygen/verify', {
    method: 'POST',
    body: JSON.stringify({ apiKey: overrideKey, baseUrl: mockBaseUrl }),
  });
  assert.equal(subRes.status, 200);
  assert.equal(subRes.body.status, 'authenticated');
  assert.equal(subRes.body.loggedIn, true);
  assert.equal(subRes.body.readyToGenerate, true);
  assert.equal(subRes.body.account.billingType, 'subscription');
  assert.equal(subRes.body.account.subscriptionPlan, 'creator');
  assert.equal(subRes.body.account.premiumCreditsRemaining, 120);
  assert.equal(subRes.body.account.premiumCreditsResetsAt, 1796169600);
  assert.equal(subRes.body.account.addOnCreditsRemaining, 30);
  assert.equal(subRes.body.config.maskedApiKey, 'hg_l••••9876', 'Verify must not overwrite persisted DB key');
  assert.ok(!subRes.rawText.includes(overrideKey));

  // Usage-based v3 fields
  mockState.accountMode = 'usage_based';
  const usageRes = await apiFetch('/api/heygen/status');
  assert.equal(usageRes.status, 200);
  assert.equal(usageRes.body.status, 'authenticated');
  assert.equal(usageRes.body.account.billingType, 'usage_based');
  assert.equal(usageRes.body.account.usageSpendingUsd, 15.5);
  assert.equal(usageRes.body.account.usageCapUsd, 100);

  // read_only scope -> authenticated_read_only
  mockState.accountMode = 'read_only';
  const roRes = await apiFetch('/api/heygen/status');
  assert.equal(roRes.body.status, 'authenticated_read_only');
  assert.equal(roRes.body.loggedIn, true);
  assert.equal(roRes.body.readyToGenerate, false);

  // 401 -> invalid_or_expired
  mockState.accountMode = 'invalid_401';
  const unauthRes = await apiFetch('/api/heygen/status');
  assert.equal(unauthRes.body.status, 'invalid_or_expired');
  assert.equal(unauthRes.body.loggedIn, false);
  assert.equal(unauthRes.body.readyToGenerate, false);

  // Past expires_at -> invalid_or_expired
  mockState.accountMode = 'expired';
  const expRes = await apiFetch('/api/heygen/status');
  assert.equal(expRes.body.status, 'invalid_or_expired');
  assert.equal(expRes.body.errorCode, 'api_key_expired');
  assert.equal(expRes.body.loggedIn, false);

  // 403 -> forbidden
  mockState.accountMode = 'forbidden_403';
  const forbRes = await apiFetch('/api/heygen/status');
  assert.equal(forbRes.body.status, 'forbidden');
  assert.equal(forbRes.body.loggedIn, false);

  // Zero wallet -> insufficient_balance
  mockState.accountMode = 'zero_wallet';
  const zwRes = await apiFetch('/api/heygen/status');
  assert.equal(zwRes.body.status, 'insufficient_balance');
  assert.equal(zwRes.body.loggedIn, true);
  assert.equal(zwRes.body.readyToGenerate, false);

  // Zero subscription credits -> insufficient_balance
  mockState.accountMode = 'zero_subscription';
  const zsRes = await apiFetch('/api/heygen/status');
  assert.equal(zsRes.body.status, 'insufficient_balance');
  assert.equal(zsRes.body.loggedIn, true);
  assert.equal(zsRes.body.readyToGenerate, false);

  // Usage over cap -> insufficient_balance
  mockState.accountMode = 'usage_over_cap';
  const uocRes = await apiFetch('/api/heygen/status');
  assert.equal(uocRes.body.status, 'insufficient_balance');

  // 429 -> query_failed
  mockState.accountMode = 'rate_limit_429';
  const rlRes = await apiFetch('/api/heygen/status');
  assert.equal(rlRes.body.status, 'query_failed');
  assert.equal(rlRes.body.errorCode, 'rate_limit_exceeded');
  assert.match(rlRes.body.message, /7 秒/);
  assert.doesNotMatch(rlRes.body.message, /Too many requests/);

  // 500 -> query_failed
  mockState.accountMode = 'upstream_500';
  const s500Res = await apiFetch('/api/heygen/status');
  assert.equal(s500Res.body.status, 'query_failed');
  assert.equal(s500Res.body.errorCode, 'internal_error');

  // Network error via unreachable baseUrl on verify -> query_failed
  const netRes = await apiFetch('/api/heygen/verify', {
    method: 'POST',
    body: JSON.stringify({
      apiKey: 'hg_network_test_1234',
      baseUrl: 'http://127.0.0.1:1',
    }),
  });
  assert.equal(netRes.status, 200);
  assert.equal(netRes.body.status, 'query_failed');
  assert.equal(netRes.body.errorCode, 'network_error');
});

test('5. DELETE /api/heygen/config clears DB config and returns to unconfigured', async () => {
  const delRes = await apiFetch('/api/heygen/config', { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.cleared, true);
  assert.equal(delRes.body.status.status, 'unconfigured');
  assert.equal(delRes.body.status.config.configured, false);
  assert.equal(delRes.body.status.config.source, 'none');
});

test('6. GET /api/heygen/preflight computes credits/USD/rounding and surfaces blockers', async () => {
  // Re-save valid config
  mockState.accountMode = 'wallet';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_preflight_key_5678',
      baseUrl: mockBaseUrl,
      defaultModel: 'heygen-avatar-6-turbo',
      defaultResolution: '1080p',
    }),
  });

  // Whole-second ceiling rounding: 3.2s -> 4s
  const turbo1080 = await apiFetch(
    '/api/heygen/preflight?durationSec=3.2&model=heygen-avatar-6-turbo&resolution=1080p',
  );
  assert.equal(turbo1080.status, 200);
  assert.equal(turbo1080.body.ready, true);
  assert.equal(turbo1080.body.estimatedDurationSec, 4);
  assert.equal(turbo1080.body.estimatedCredits, 40);
  assert.equal(turbo1080.body.estimatedUsd, 0.2);
  assert.equal(turbo1080.body.blockers.length, 0);
  assert.ok(turbo1080.body.warnings.some((w) => w.includes('向上取整')));
  assert.equal(turbo1080.body.usageSpec.apiVersion, 'v3');
  assert.equal(turbo1080.body.usageSpec.authHeader, 'X-Api-Key');

  const std2k = await apiFetch(
    '/api/heygen/preflight?durationSec=4&model=heygen-avatar-6&resolution=2k',
  );
  assert.equal(std2k.status, 200);
  assert.equal(std2k.body.ready, true);
  assert.equal(std2k.body.estimatedCredits, 116);
  assert.equal(std2k.body.estimatedUsd, 0.58);

  // Out-of-range duration (<2s and >60s)
  const tooShort = await apiFetch('/api/heygen/preflight?durationSec=1.5');
  assert.equal(tooShort.body.ready, false);
  assert.ok(tooShort.body.blockers.some((b) => b.includes('2–60')));

  const tooLong = await apiFetch('/api/heygen/preflight?durationSec=61');
  assert.equal(tooLong.body.ready, false);
  assert.ok(tooLong.body.blockers.some((b) => b.includes('2–60')));

  // Low wallet balance ($0.10 < $0.20)
  mockState.accountMode = 'low_wallet';
  const lowWallet = await apiFetch(
    '/api/heygen/preflight?durationSec=4&model=heygen-avatar-6-turbo&resolution=1080p',
  );
  assert.equal(lowWallet.body.ready, false);
  assert.ok(lowWallet.body.blockers.some((b) => b.includes('钱包余额')));

  // Free plan with low credits (25 < 40) + watermark warning
  mockState.accountMode = 'free_low_credits';
  const lowSub = await apiFetch(
    '/api/heygen/preflight?durationSec=4&model=heygen-avatar-6-turbo&resolution=1080p',
  );
  assert.equal(lowSub.body.ready, false);
  assert.ok(lowSub.body.blockers.some((b) => b.includes('剩余积分')));
  assert.ok(lowSub.body.warnings.some((w) => w.includes('水印')));

  // Read-only key
  mockState.accountMode = 'read_only';
  const roPre = await apiFetch('/api/heygen/preflight?durationSec=4');
  assert.equal(roPre.body.ready, false);
  assert.ok(roPre.body.blockers.some((b) => b.includes('read_only')));
});

test('7. End-to-end HeyGen direct generation, caching, duplicate-billing prevention, and channel isolation', async () => {
  mockState.accountMode = 'wallet';
  mockState.videoMode = 'ok';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_gen_key_2468',
      baseUrl: mockBaseUrl,
      defaultModel: 'heygen-avatar-6-turbo',
      defaultResolution: '1080p',
    }),
  });

  // Create fresh project
  const projRes = await apiFetch('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: 'HeyGen E2E Project' }),
  });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.project.id;

  const portrait = await uploadMediaAsset(
    projectId,
    'portrait',
    'portrait.png',
    'image/png',
    portraitPngPath,
  );
  const narration = await uploadMediaAsset(
    projectId,
    'narration',
    'narration.wav',
    'audio/wav',
    narrationWavPath,
  );

  // Create draft (with 3s narration and no broll -> single 3s avatar clip)
  const draftRes = await apiFetch(`/api/video-projects/${projectId}/drafts`, {
    method: 'POST',
    body: JSON.stringify({
      portraitAssetId: portrait.id,
      narrationAssetId: narration.id,
      captions: [{ text: '你好，欢迎使用数字人工作台。', startFrame: 0, endFrame: 90 }],
    }),
  });
  assert.equal(draftRes.status, 201, `Draft create failed: ${draftRes.rawText}`);
  const baseRevision = draftRes.body.draft.revision;

  // A. End-to-end HeyGen direct generation
  resetMockCounters();
  const genRes = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({
        channel: 'heygen-direct',
        model: 'heygen-avatar-6-turbo',
        resolution: '1080p',
        performancePrompt: 'Calm presenter',
      }),
    },
  );
  assert.equal(genRes.status, 200, `Avatar generation failed: ${genRes.rawText}`);
  assert.equal(genRes.body.channelUsed, 'heygen-direct');
  assert.equal(genRes.body.clipsGenerated, 1);
  assert.equal(genRes.body.revision, baseRevision + 1);
  assert.equal(genRes.body.generatedClips.length, 1);
  assert.equal(genRes.body.generatedClips[0].cached, false);
  assert.equal(genRes.body.generatedClips[0].provider, 'heygen-avatar-6-turbo');
  assert.ok(genRes.body.generatedClips[0].providerJobId);

  const assetUploads = mockState.requests.filter(
    (r) => r.method === 'POST' && r.path === '/v3/assets',
  );
  const avatarSubmits = mockState.requests.filter(
    (r) => r.method === 'POST' && r.path === '/v3/models/avatars',
  );
  const videoPolls = mockState.requests.filter(
    (r) => r.method === 'GET' && r.path.startsWith('/v3/videos/'),
  );
  const mp4Downloads = mockState.requests.filter(
    (r) => r.method === 'GET' && r.path.startsWith('/cdn/videos/'),
  );
  assert.equal(assetUploads.length, 2, 'Should upload portrait + sliced WAV to /v3/assets');
  assert.equal(avatarSubmits.length, 1, 'Should submit 1 job to /v3/models/avatars');
  assert.equal(videoPolls.length, 3, 'Should poll pending -> processing -> completed');
  assert.equal(mp4Downloads.length, 1, 'Should download completed MP4');

  const submitPayload = JSON.parse(avatarSubmits[0].bodyText);
  assert.equal(submitPayload.model, 'heygen-avatar-6-turbo');
  assert.equal(submitPayload.resolution, '1080p');
  assert.equal(submitPayload.motion_prompt, 'Calm presenter');
  assert.equal(submitPayload.reference_images[0].type, 'asset_id');
  assert.equal(submitPayload.audio.type, 'asset_id');

  // Verify asset & cache rows in SQLite
  const generatedAssetId = genRes.body.generatedClips[0].assetId;
  const cachedAssetRow = db
    .prepare('SELECT * FROM assets WHERE id = ?')
    .get(generatedAssetId);
  assert.equal(cachedAssetRow.status, 'ready');
  assert.equal(cachedAssetRow.kind, 'avatar');

  // B. Second call with same parameters hits avatar_clip_cache without upstream HTTP calls
  resetMockCounters();
  const cachedRes = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({
        channel: 'heygen-direct',
        model: 'heygen-avatar-6-turbo',
        resolution: '1080p',
        performancePrompt: 'Calm presenter',
      }),
    },
  );
  assert.equal(cachedRes.status, 200);
  assert.equal(cachedRes.body.generatedClips[0].cached, true);
  assert.equal(cachedRes.body.generatedClips[0].assetId, generatedAssetId);
  assert.equal(mockState.requests.length, 0, 'Cache hit should not call HeyGen upstream');

  // C. Duplicate billing prevention across poll_timeout -> retry
  resetMockCounters();
  mockState.videoMode = 'poll_timeout';
  const timeoutRes = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({
        channel: 'heygen-direct',
        model: 'heygen-avatar-6',
        resolution: '2k',
        performancePrompt: 'Timeout retry test',
      }),
    },
  );
  assert.equal(timeoutRes.status, 504);
  assert.equal(timeoutRes.body.errorCode, 'heygen_poll_timeout');
  assert.equal(
    mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
    1,
  );

  // Switch upstream back to ok and retry exact same request -> must resume polling without re-submitting
  resetMockCounters();
  mockState.videoMode = 'ok';
  const retryRes = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({
        channel: 'heygen-direct',
        model: 'heygen-avatar-6',
        resolution: '2k',
        performancePrompt: 'Timeout retry test',
      }),
    },
  );
  assert.equal(retryRes.status, 200, `Retry after timeout failed: ${retryRes.rawText}`);
  assert.equal(
    mockState.requests.filter((r) => r.path === '/v3/assets').length,
    0,
    'Retry after poll_timeout must not re-upload assets',
  );
  assert.equal(
    mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
    0,
    'Retry after poll_timeout must NOT submit a duplicate paid job',
  );
  assert.ok(
    mockState.requests.filter((r) => r.path.startsWith('/v3/videos/')).length >= 1,
    'Retry must resume polling existing video_id',
  );

  // D. Explicit heygen-direct error must return structured 4xx/5xx and NOT silently fall back to local-ffmpeg
  resetMockCounters();
  mockState.videoMode = 'submit_402';
  const fail402Res = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({
        channel: 'heygen-direct',
        model: 'heygen-avatar-6-turbo',
        resolution: '1080p',
        performancePrompt: 'Explicit 402 test',
      }),
    },
  );
  assert.equal(fail402Res.status, 402);
  assert.equal(fail402Res.body.errorCode, 'insufficient_credit');
  assert.equal(fail402Res.body.channel, 'heygen-direct');
  assert.equal(typeof fail402Res.body.error, 'string');

  mockState.videoMode = 'submit_401';
  const fail401Res = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({
        channel: 'heygen-direct',
        model: 'heygen-avatar-6-turbo',
        resolution: '1080p',
        performancePrompt: 'Explicit 401 test',
      }),
    },
  );
  assert.equal(fail401Res.status, 401);
  assert.equal(fail401Res.body.channel, 'heygen-direct');

  // E. local-ffmpeg channel stays intact even when HeyGen upstream fails, and its cache does NOT collide with heygen-direct
  resetMockCounters();
  const localRes = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({
        channel: 'local-ffmpeg',
        model: 'heygen-avatar-6-turbo',
        resolution: '1080p',
        performancePrompt: 'Channel isolation test',
      }),
    },
  );
  assert.equal(localRes.status, 200, `local-ffmpeg failed: ${localRes.rawText}`);
  assert.equal(localRes.body.channelUsed, 'local-ffmpeg');
  assert.equal(localRes.body.generatedClips[0].provider, 'local-ffmpeg-avatar');
  assert.equal(mockState.requests.length, 0, 'local-ffmpeg should not contact HeyGen');

  // Now call heygen-direct with the exact same model/resolution/prompt:
  // It MUST NOT return the cached local-ffmpeg clip!
  mockState.videoMode = 'ok';
  const directAfterLocal = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({
        channel: 'heygen-direct',
        model: 'heygen-avatar-6-turbo',
        resolution: '1080p',
        performancePrompt: 'Channel isolation test',
      }),
    },
  );
  assert.equal(directAfterLocal.status, 200);
  assert.equal(directAfterLocal.body.channelUsed, 'heygen-direct');
  assert.equal(directAfterLocal.body.generatedClips[0].provider, 'heygen-avatar-6-turbo');
  assert.notEqual(
    directAfterLocal.body.generatedClips[0].assetId,
    localRes.body.generatedClips[0].assetId,
    'local-ffmpeg cache must not collide with heygen-direct',
  );
});

test('8. Concurrent double-click Promise.all coalesces into 1 HeyGen upload pair and 1 submit', async () => {
  mockState.accountMode = 'wallet';
  mockState.videoMode = 'ok';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_concurrent_key_1111',
      baseUrl: mockBaseUrl,
      defaultModel: 'heygen-avatar-6-turbo',
      defaultResolution: '1080p',
    }),
  });

  const projRes = await apiFetch('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: 'HeyGen Concurrency Project' }),
  });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.project.id;

  const portrait = await uploadMediaAsset(
    projectId,
    'portrait',
    'portrait.png',
    'image/png',
    portraitPngPath,
  );
  const narration = await uploadMediaAsset(
    projectId,
    'narration',
    'narration.wav',
    'audio/wav',
    narrationWavPath,
  );

  const draftRes = await apiFetch(`/api/video-projects/${projectId}/drafts`, {
    method: 'POST',
    body: JSON.stringify({
      portraitAssetId: portrait.id,
      narrationAssetId: narration.id,
      captions: [{ text: '并发防重放测试。', startFrame: 0, endFrame: 90 }],
    }),
  });
  assert.equal(draftRes.status, 201);
  const baseRevision = draftRes.body.draft.revision;

  resetMockCounters();
  mockState.submitDelayMs = 80;
  try {
    const payload = JSON.stringify({
      channel: 'heygen-direct',
      model: 'heygen-avatar-6-turbo',
      resolution: '1080p',
      performancePrompt: 'Double click race test',
    });

    const [r1, r2] = await Promise.all([
      apiFetch(`/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`, {
        method: 'POST',
        body: payload,
      }),
      apiFetch(`/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`, {
        method: 'POST',
        body: payload,
      }),
    ]);

    assert.equal(r1.status, 200, `r1 failed: ${r1.rawText}`);
    assert.equal(r2.status, 200, `r2 failed: ${r2.rawText}`);
    assert.equal(r1.body.channelUsed, 'heygen-direct');
    assert.equal(r2.body.channelUsed, 'heygen-direct');
    assert.ok(r1.body.generatedClips[0].providerJobId);
    assert.equal(
      r1.body.generatedClips[0].providerJobId,
      r2.body.generatedClips[0].providerJobId,
      'Both concurrent responses must share the exact same providerJobId',
    );
    assert.equal(
      r1.body.generatedClips[0].assetId,
      r2.body.generatedClips[0].assetId,
      'Both concurrent responses must reference the exact same generated clip asset',
    );
    const cachedFlags = [
      r1.body.generatedClips[0].cached,
      r2.body.generatedClips[0].cached,
    ].sort();
    assert.deepEqual(cachedFlags, [false, true]);

    const assetUploads = mockState.requests.filter(
      (r) => r.method === 'POST' && r.path === '/v3/assets',
    );
    const avatarSubmits = mockState.requests.filter(
      (r) => r.method === 'POST' && r.path === '/v3/models/avatars',
    );
    assert.equal(assetUploads.length, 2, 'Should trigger exactly 1 /v3/assets upload pair (2 files)');
    assert.equal(avatarSubmits.length, 1, 'Should trigger exactly 1 /v3/models/avatars submission');
  } finally {
    mockState.submitDelayMs = 0;
  }
});

test('9. Empty/null data on /v3/users/me or /v3/api_keys/self returns query_failed (invalid_response)', async () => {
  mockState.accountMode = 'wallet';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_invalid_shape_key_2222',
      baseUrl: mockBaseUrl,
      verify: false,
    }),
  });

  try {
    for (const badBody of ['{}', '{"data":null}', '{"data":{}}', '{"data":[]}']) {
      mockState.meRawOverride = { statusCode: 200, body: badBody };
      mockState.keyRawOverride = null;
      const res = await apiFetch('/api/heygen/status');
      assert.equal(res.status, 200);
      assert.equal(res.body.status, 'query_failed', `Expected query_failed for /v3/users/me ${badBody}`);
      assert.equal(res.body.loggedIn, false);
      assert.equal(res.body.readyToGenerate, false);
      assert.equal(res.body.errorCode, 'invalid_response');
    }

    for (const badKeyBody of ['{}', '{"data":null}', '{"data":{}}']) {
      mockState.meRawOverride = null;
      mockState.keyRawOverride = { statusCode: 200, body: badKeyBody };
      const res = await apiFetch('/api/heygen/status');
      assert.equal(res.status, 200);
      assert.equal(res.body.status, 'query_failed', `Expected query_failed for /v3/api_keys/self ${badKeyBody}`);
      assert.equal(res.body.loggedIn, false);
      assert.equal(res.body.readyToGenerate, false);
      assert.equal(res.body.errorCode, 'invalid_response');
    }
  } finally {
    mockState.meRawOverride = null;
    mockState.keyRawOverride = null;
  }
});

test('10. Non-JSON 200/202 on generation endpoints return HTTP 502 malformed_json and preserve provider_jobs on poll', async () => {
  mockState.accountMode = 'wallet';
  mockState.videoMode = 'ok';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_malformed_json_key_3333',
      baseUrl: mockBaseUrl,
    }),
  });

  const projRes = await apiFetch('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: 'HeyGen Malformed JSON Project' }),
  });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.project.id;

  const portrait = await uploadMediaAsset(
    projectId,
    'portrait',
    'portrait.png',
    'image/png',
    portraitPngPath,
  );
  const narration = await uploadMediaAsset(
    projectId,
    'narration',
    'narration.wav',
    'audio/wav',
    narrationWavPath,
  );

  const draftRes = await apiFetch(`/api/video-projects/${projectId}/drafts`, {
    method: 'POST',
    body: JSON.stringify({
      portraitAssetId: portrait.id,
      narrationAssetId: narration.id,
      captions: [{ text: '非 JSON 响应测试。', startFrame: 0, endFrame: 90 }],
    }),
  });
  assert.equal(draftRes.status, 201);
  const baseRevision = draftRes.body.draft.revision;

  try {
    // A. /v3/assets returns 200 text/plain non-JSON
    mockState.assetsRawOverride = { statusCode: 200, contentType: 'text/plain', body: 'NOT_JSON_{' };
    const assetsBad = await apiFetch(
      `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
      {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: 'Malformed assets test',
        }),
      },
    );
    assert.equal(assetsBad.status, 502);
    assert.equal(assetsBad.body.errorCode, 'malformed_json');
    assert.equal(assetsBad.body.channel, 'heygen-direct');
    mockState.assetsRawOverride = null;

    // B. /v3/models/avatars returns 202 text/plain non-JSON
    mockState.submitRawOverride = { statusCode: 202, contentType: 'text/html', body: '<html>oops</html>' };
    const submitBad = await apiFetch(
      `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
      {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: 'Malformed submit test',
        }),
      },
    );
    assert.equal(submitBad.status, 502);
    assert.equal(submitBad.body.errorCode, 'malformed_json');
    assert.equal(submitBad.body.channel, 'heygen-direct');
    mockState.submitRawOverride = null;

    // C. /v3/videos/{id} poll returns 200 text/plain non-JSON -> 502 malformed_json AND preserves provider_jobs row
    resetMockCounters();
    mockState.pollRawOverride = { statusCode: 200, contentType: 'text/plain', body: 'invalid-poll-json' };
    const pollBad = await apiFetch(
      `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
      {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: 'Malformed poll test',
        }),
      },
    );
    assert.equal(pollBad.status, 502);
    assert.equal(pollBad.body.errorCode, 'malformed_json');
    assert.equal(pollBad.body.channel, 'heygen-direct');
    assert.equal(
      mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
      1,
    );

    // Clear override and retry -> must resume polling existing job without submitting duplicate
    resetMockCounters();
    mockState.pollRawOverride = null;
    const retryOk = await apiFetch(
      `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
      {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: 'Malformed poll test',
        }),
      },
    );
    assert.equal(retryOk.status, 200, `Retry after poll malformed_json failed: ${retryOk.rawText}`);
    assert.equal(
      mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
      0,
      'provider_jobs must be preserved on poll malformed_json to avoid duplicate billing',
    );
  } finally {
    mockState.assetsRawOverride = null;
    mockState.submitRawOverride = null;
    mockState.pollRawOverride = null;
  }
});

test('11. Non-ASCII / control-char apiKey rejected with 400 invalid_api_key at save and verify', async () => {
  for (const badKey of ['hg_bad\nnewline_key', 'hg_bad\r\ncrlf_key', 'hg_中文_key_1234', 'hg_ctrl\x00key']) {
    const saveRes = await apiFetch('/api/heygen/config', {
      method: 'PUT',
      body: JSON.stringify({ apiKey: badKey }),
    });
    assert.equal(saveRes.status, 400, `Expected 400 for PUT /config with badKey=${JSON.stringify(badKey)}`);
    assert.equal(saveRes.body.errorCode, 'invalid_api_key');

    const verifyRes = await apiFetch('/api/heygen/verify', {
      method: 'POST',
      body: JSON.stringify({ apiKey: badKey, baseUrl: mockBaseUrl }),
    });
    assert.equal(verifyRes.status, 400, `Expected 400 for POST /verify with badKey=${JSON.stringify(badKey)}`);
    assert.equal(verifyRes.body.errorCode, 'invalid_api_key');
  }
});

test('12. fetchHeyGenV3Json honors Math.min(15000, HEYGEN_TIMEOUT_MS) on slow status upstream', async () => {
  mockState.accountMode = 'wallet';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_timeout_cap_1234',
      baseUrl: mockBaseUrl,
      verify: false,
    }),
  });

  try {
    resetMockCounters();
    // HEYGEN_TIMEOUT_MS is set to 250ms in test harness; 600ms upstream delay must abort as query_failed
    mockState.meDelayMs = 600;
    const t0 = Date.now();
    const res = await apiFetch('/api/heygen/status');
    const elapsed = Date.now() - t0;

    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'query_failed');
    assert.equal(res.body.errorCode, 'network_error');
    assert.equal(res.body.readyToGenerate, false);
    assert.ok(elapsed < 1500, `Expected status timeout abort < 1500ms, got ${elapsed}ms`);
  } finally {
    mockState.meDelayMs = 0;
  }
});

test('13. Bounded 429 retry recovery and exhaustion on assets, avatar submit, and video poll', async () => {
  mockState.accountMode = 'wallet';
  mockState.videoMode = 'ok';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_retry_429_5678',
      baseUrl: mockBaseUrl,
      defaultModel: 'heygen-avatar-6-turbo',
      defaultResolution: '1080p',
    }),
  });

  const projRes = await apiFetch('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: 'HeyGen 429 Retry Project' }),
  });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.project.id;

  const portrait = await uploadMediaAsset(
    projectId,
    'portrait',
    'portrait.png',
    'image/png',
    portraitPngPath,
  );
  const narration = await uploadMediaAsset(
    projectId,
    'narration',
    'narration.wav',
    'audio/wav',
    narrationWavPath,
  );

  const draftRes = await apiFetch(`/api/video-projects/${projectId}/drafts`, {
    method: 'POST',
    body: JSON.stringify({
      portraitAssetId: portrait.id,
      narrationAssetId: narration.id,
      captions: [{ text: '429重试测试片段。', startFrame: 0, endFrame: 90 }],
    }),
  });
  assert.equal(draftRes.status, 201);
  const baseRevision = draftRes.body.draft.revision;

  try {
    // A. Transient 429 across assets (1), submit (2), and poll (1) recovers to 200
    resetMockCounters();
    mockState.assetsFail429Count = 1;
    mockState.submitFail429Count = 2;
    mockState.pollFail429Count = 1;
    mockState.failRetryAfterSec = '0';

    const recovered = await apiFetch(
      `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
      {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: '429 transient recovery test',
        }),
      },
    );
    assert.equal(recovered.status, 200, `Expected 429 retry recovery 200, got: ${recovered.rawText}`);
    assert.equal(recovered.body.channelUsed, 'heygen-direct');
    assert.equal(
      mockState.requests.filter((r) => r.path === '/v3/assets').length,
      3,
      'Expected 1 failed 429 + 2 valid asset uploads',
    );
    assert.equal(
      mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
      3,
      'Expected 2 failed 429 + 1 succeeded avatar submit',
    );
    assert.equal(
      mockState.requests.filter((r) => r.path.startsWith('/v3/videos/')).length,
      4,
      'Expected 1 failed 429 + 3 polls (pending -> processing -> completed)',
    );

    // B. Exhausted 429 on submit (5 > max 2 retries) surfaces HTTP 429 without local-ffmpeg fallback
    resetMockCounters();
    mockState.submitFail429Count = 5;
    mockState.failRetryAfterSec = '0';

    const submitExhausted = await apiFetch(
      `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
      {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: '429 submit exhaustion test',
        }),
      },
    );
    assert.equal(submitExhausted.status, 429);
    assert.equal(submitExhausted.body.channel, 'heygen-direct');
    assert.equal(
      mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
      3,
      'Expected initial attempt + 2 retries = 3 submit attempts',
    );

    // C. Exhausted 429 on poll surfaces HTTP 429 (not 504) and preserves provider_jobs row
    resetMockCounters();
    mockState.pollFail429Count = 5;
    mockState.failRetryAfterSec = '0';

    const pollExhausted = await apiFetch(
      `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
      {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: '429 poll exhaustion test',
        }),
      },
    );
    assert.equal(pollExhausted.status, 429, `Expected 429 on poll exhaustion, got: ${pollExhausted.rawText}`);
    assert.equal(pollExhausted.body.channel, 'heygen-direct');
    assert.equal(
      mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
      1,
    );

    // Resuming after poll 429 exhaustion must reuse provider_jobs without duplicate submit
    resetMockCounters();
    const resumeAfterPoll429 = await apiFetch(
      `/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`,
      {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: '429 poll exhaustion test',
        }),
      },
    );
    assert.equal(
      resumeAfterPoll429.status,
      200,
      `Resume after poll 429 failed: ${resumeAfterPoll429.rawText}`,
    );
    assert.equal(
      mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
      0,
      'provider_jobs must remain intact after poll 429 exhaustion',
    );
  } finally {
    resetMockCounters();
  }
});

test('14. Top-level JSON null and array on status endpoints return errorCode invalid_response (never http_200)', async () => {
  mockState.accountMode = 'wallet';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_null_json_9012',
      baseUrl: mockBaseUrl,
      verify: false,
    }),
  });

  try {
    for (const [label, bodyText] of [
      ['null', 'null'],
      ['array', '[]'],
    ]) {
      mockState.meRawOverride = { statusCode: 200, contentType: 'application/json', body: bodyText };
      mockState.keyRawOverride = null;
      const meNull = await apiFetch('/api/heygen/status');
      assert.equal(meNull.status, 200);
      assert.equal(meNull.body.status, 'query_failed', `Expected query_failed for /v3/users/me ${label}`);
      assert.equal(
        meNull.body.errorCode,
        'invalid_response',
        `Expected invalid_response for /v3/users/me ${label}, got ${meNull.body.errorCode}`,
      );

      mockState.meRawOverride = null;
      mockState.keyRawOverride = { statusCode: 200, contentType: 'application/json', body: bodyText };
      const keyNull = await apiFetch('/api/heygen/status');
      assert.equal(keyNull.status, 200);
      assert.equal(keyNull.body.status, 'query_failed', `Expected query_failed for /v3/api_keys/self ${label}`);
      assert.equal(
        keyNull.body.errorCode,
        'invalid_response',
        `Expected invalid_response for /v3/api_keys/self ${label}, got ${keyNull.body.errorCode}`,
      );
    }
  } finally {
    mockState.meRawOverride = null;
    mockState.keyRawOverride = null;
  }
});

test('15. Concurrent auto vs explicit heygen-direct isolate fallback/errors while coalescing upstream job', async () => {
  mockState.accountMode = 'wallet';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_coalesce_iso_3456',
      baseUrl: mockBaseUrl,
      defaultModel: 'heygen-avatar-6-turbo',
      defaultResolution: '1080p',
    }),
  });

  const projRes = await apiFetch('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: 'HeyGen Coalesce Isolation Project' }),
  });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.project.id;

  const portrait = await uploadMediaAsset(
    projectId,
    'portrait',
    'portrait.png',
    'image/png',
    portraitPngPath,
  );
  const narration = await uploadMediaAsset(
    projectId,
    'narration',
    'narration.wav',
    'audio/wav',
    narrationWavPath,
  );

  const draftRes = await apiFetch(`/api/video-projects/${projectId}/drafts`, {
    method: 'POST',
    body: JSON.stringify({
      portraitAssetId: portrait.id,
      narrationAssetId: narration.id,
      captions: [{ text: '并发隔离测试片段。', startFrame: 0, endFrame: 90 }],
    }),
  });
  assert.equal(draftRes.status, 201);
  const baseRevision = draftRes.body.draft.revision;

  try {
    // A. Failure case: concurrent auto + explicit heygen-direct when upstream returns 402
    resetMockCounters();
    mockState.videoMode = 'submit_402';
    mockState.submitDelayMs = 80;

    const [autoFailRes, explicitFailRes] = await Promise.all([
      apiFetch(`/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`, {
        method: 'POST',
        body: JSON.stringify({
          channel: 'auto',
          performancePrompt: 'Concurrent failure isolation',
        }),
      }),
      apiFetch(`/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`, {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: 'Concurrent failure isolation',
        }),
      }),
    ]);

    assert.equal(autoFailRes.status, 200, `Expected auto fallback 200, got: ${autoFailRes.rawText}`);
    assert.equal(autoFailRes.body.channelUsed, 'local-ffmpeg');
    assert.equal(autoFailRes.body.degraded, true);
    assert.equal(autoFailRes.body.fallback, true);
    assert.match(String(autoFailRes.body.fallbackReason), /余额|积分/);
    assert.equal(autoFailRes.body.fallbackCode, 'insufficient_credit');
    assert.match(String(autoFailRes.body.degradedReason), /余额|积分/);
    assert.doesNotMatch(String(autoFailRes.body.degradedReason), /Your account|[A-Za-z]{4,}/);
    assert.doesNotMatch(String(autoFailRes.body.fallbackReason), /Your account|[A-Za-z]{4,}/);
    assert.equal(explicitFailRes.status, 402, `Expected explicit 402, got: ${explicitFailRes.rawText}`);
    assert.equal(explicitFailRes.body.errorCode, 'insufficient_credit');
    assert.match(String(explicitFailRes.body.error), /余额|积分/);
    assert.doesNotMatch(String(explicitFailRes.body.error), /Your account/);
    assert.equal(explicitFailRes.body.channel, 'heygen-direct');
    assert.equal(
      mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
      1,
      'Upstream direct job must be coalesced to 1 submit across auto and explicit callers',
    );

    const mcp = await import('../dist/mcp/server.js');
    const mcpRes = await mcp.callMcpTool('workbench_generate_avatar_clips', {
      projectId,
      revision: baseRevision,
    });
    assert.equal(mcpRes.ok, true, mcpRes.error);
    assert.equal(mcpRes.result.fallback, true);
    assert.match(String(mcpRes.result.fallbackReason), /余额|积分/);
    assert.equal(mcpRes.result.fallbackCode, 'insufficient_credit');
    assert.doesNotMatch(JSON.stringify(mcpRes.result), /Your account|datatype mismatch/);

    // B. Success case: concurrent auto + explicit heygen-direct share single upstream paid job
    resetMockCounters();
    mockState.videoMode = 'ok';
    mockState.submitDelayMs = 80;

    const [autoOkRes, explicitOkRes] = await Promise.all([
      apiFetch(`/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`, {
        method: 'POST',
        body: JSON.stringify({
          channel: 'auto',
          performancePrompt: 'Concurrent success coalescing',
        }),
      }),
      apiFetch(`/api/video-projects/${projectId}/drafts/${baseRevision}/avatar-clips`, {
        method: 'POST',
        body: JSON.stringify({
          channel: 'heygen-direct',
          performancePrompt: 'Concurrent success coalescing',
        }),
      }),
    ]);

    assert.equal(autoOkRes.status, 200, `Expected auto 200, got: ${autoOkRes.rawText}`);
    assert.equal(explicitOkRes.status, 200, `Expected explicit 200, got: ${explicitOkRes.rawText}`);
    assert.equal(autoOkRes.body.channelUsed, 'heygen-direct');
    assert.equal(explicitOkRes.body.channelUsed, 'heygen-direct');
    assert.equal(
      mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
      1,
      'Concurrent auto and explicit heygen-direct must trigger only 1 paid upstream submission',
    );
  } finally {
    mockState.videoMode = 'ok';
    resetMockCounters();
  }
});

test('V-102 / F-18: auto channel blocks HeyGen preflight failures before any upstream submit', async () => {
  mockState.accountMode = 'wallet';
  mockState.videoMode = 'ok';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_preflight_block_auto',
      baseUrl: mockBaseUrl,
      defaultModel: 'heygen-avatar-6-turbo',
      defaultResolution: '1080p',
    }),
  });

  const shortWav = path.join(tempRoot, 'fixtures', 'short-1_5s.wav');
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=330:duration=1.5',
    '-acodec',
    'pcm_s16le',
    '-ar',
    '44100',
    '-ac',
    '1',
    shortWav,
  ]);

  const projRes = await apiFetch('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: 'Auto preflight block' }),
  });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.project.id;
  const portrait = await uploadMediaAsset(
    projectId,
    'portrait',
    'portrait.png',
    'image/png',
    portraitPngPath,
  );
  const narration = await uploadMediaAsset(
    projectId,
    'narration',
    'short.wav',
    'audio/wav',
    shortWav,
  );
  const draftRes = await apiFetch(`/api/video-projects/${projectId}/drafts`, {
    method: 'POST',
    body: JSON.stringify({
      portraitAssetId: portrait.id,
      narrationAssetId: narration.id,
      layoutMode: 'full-avatar',
    }),
  });
  assert.equal(draftRes.status, 201, draftRes.rawText);
  resetMockCounters();
  const blocked = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${draftRes.body.draft.revision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({ channel: 'auto', allowLocalFallback: true }),
    },
  );
  assert.equal(blocked.status, 422, blocked.rawText);
  assert.equal(blocked.body.code, 'HEYGEN_PREFLIGHT_BLOCKED');
  assert.match(String(blocked.body.error), /2/);
  assert.doesNotMatch(String(blocked.body.error), /[A-Za-z]{4,}/);
  assert.equal(
    mockState.requests.filter((r) => r.path === '/v3/models/avatars').length,
    0,
    'preflight block must not submit a paid HeyGen job',
  );
  resetMockCounters();
  const blockedDirect = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${draftRes.body.draft.revision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({ channel: 'heygen-direct' }),
    },
  );
  assert.equal(blockedDirect.status, 422, blockedDirect.rawText);
  assert.equal(blockedDirect.body.code, 'HEYGEN_PREFLIGHT_BLOCKED');
  assert.match(String(blockedDirect.body.error), /1\.50/);
  assert.equal(
    mockState.requests.filter((r) => r.path.startsWith('/v3/')).length,
    0,
    'a 1.5s narration must not reach HeyGen at all',
  );
});

test('V-103: turning off local fallback returns the HeyGen error instead of a silent still', async () => {
  mockState.accountMode = 'wallet';
  mockState.videoMode = 'submit_402';
  await apiFetch('/api/heygen/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'hg_no_fallback_key',
      baseUrl: mockBaseUrl,
      defaultModel: 'heygen-avatar-6-turbo',
      defaultResolution: '1080p',
    }),
  });
  const projRes = await apiFetch('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name: 'No local fallback' }),
  });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.project.id;
  const portrait = await uploadMediaAsset(
    projectId,
    'portrait',
    'portrait.png',
    'image/png',
    portraitPngPath,
  );
  const narration = await uploadMediaAsset(
    projectId,
    'narration',
    'narration.wav',
    'audio/wav',
    narrationWavPath,
  );
  const draftRes = await apiFetch(`/api/video-projects/${projectId}/drafts`, {
    method: 'POST',
    body: JSON.stringify({
      portraitAssetId: portrait.id,
      narrationAssetId: narration.id,
      captions: [{ text: '不允许静默降级。', startFrame: 0, endFrame: 90 }],
    }),
  });
  assert.equal(draftRes.status, 201, draftRes.rawText);
  const denied = await apiFetch(
    `/api/video-projects/${projectId}/drafts/${draftRes.body.draft.revision}/avatar-clips`,
    {
      method: 'POST',
      body: JSON.stringify({
        channel: 'auto',
        allowLocalFallback: false,
        performancePrompt: 'do not fall back',
      }),
    },
  );
  assert.equal(denied.status, 402, denied.rawText);
  assert.equal(denied.body.errorCode, 'insufficient_credit');
  assert.match(String(denied.body.error), /余额|积分/);
  assert.doesNotMatch(String(denied.body.error), /Your account/);
  mockState.videoMode = 'ok';
});
