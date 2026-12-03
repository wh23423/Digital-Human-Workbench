import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

let tempRoot;
let mockServer;
let mockBaseUrl;
let apiServer;
let apiBaseUrl;
let db;

/** Build a valid minimal 1-second 24kHz mono PCM16 WAV buffer */
function buildTestWavBuffer(durationSec = 1.0, freqHz = 440) {
  const sampleRate = 24000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 6000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

const TEST_WAV = buildTestWavBuffer(1.2, 330);

const mockState = {
  // 'ok' | 'invalid_401' | 'forbidden_403' | 'zero_balance' | 'key_budget_exhausted' | 'rate_limit_429' | 'disabled_key'
  accountMode: 'ok',
  // 'ok' | 'tts_402' | 'fail_second_tts'
  ttsMode: 'ok',
  ttsCallCount: 0,
  balance: 12500.5,
  requests: [],
  voiceSeq: 100,
  previewSeq: 100,
  voices: new Map([
    [
      'voc_official_zh_01',
      {
        voice_id: 'voc_official_zh_01',
        name: '温润女声 · 小晴',
        origin: 'premade',
        voice_type: 'default',
        tags: ['讲解', '自然'],
        is_favorited: false,
        preview_url: null,
        description: '清澈温柔的中文普通话女声',
        language_code: 'zh',
        gender: 'female',
        age: 'young',
        tone: ['warm', 'friendly'],
        accent: null,
        created_at_unix: 1760000000,
      },
    ],
    [
      'voc_official_zh_02',
      {
        voice_id: 'voc_official_zh_02',
        name: '川渝男声 · 阿杰',
        origin: 'premade',
        voice_type: 'default',
        tags: ['方言', '短视频'],
        is_favorited: true,
        preview_url: null,
        description: '带四川口音的幽默男声',
        language_code: 'zh',
        gender: 'male',
        age: 'young',
        tone: ['playful', 'energetic'],
        accent: 'mandarin_sichuan',
        created_at_unix: 1760000100,
      },
    ],
  ]),
  deletedVoiceIds: [],
  renamedVoices: new Map(),
};

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'x-request-id': 'req_breeze_mock_01',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function createMockBreezeServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const rawBody = await readRawBody(req);
    const apiKey = req.headers['xi-api-key'] || '';

    mockState.requests.push({
      method: req.method,
      path: pathname,
      query: url.search,
      apiKey: String(apiKey),
      contentType: String(req.headers['content-type'] || ''),
      bodyText: String(req.headers['content-type'] || '').includes('application/json')
        ? rawBody.toString('utf8')
        : `<raw ${rawBody.length} bytes>`,
    });

    if (!apiKey || apiKey === 'brz_invalid') {
      sendJson(res, 401, {
        ok: false,
        code: 'AUTH_REQUIRED',
        detail: 'Authentication required.',
        error: 'Authentication required.',
      });
      return;
    }

    if (mockState.accountMode === 'invalid_401') {
      sendJson(res, 401, {
        ok: false,
        code: 'AUTH_REQUIRED',
        detail: 'API key rejected',
        error: 'API key rejected',
      });
      return;
    }

    if (mockState.accountMode === 'forbidden_403') {
      sendJson(res, 403, {
        ok: false,
        code: 'FORBIDDEN',
        detail: 'Access forbidden for this key',
        error: 'Access forbidden for this key',
      });
      return;
    }

    if (mockState.accountMode === 'rate_limit_429') {
      sendJson(
        res,
        429,
        {
          ok: false,
          code: 'RATE_LIMITED',
          detail: 'Too many requests',
          error: 'Too many requests',
        },
        { 'Retry-After': '5' },
      );
      return;
    }

    // GET /v1/api-keys/current
    if (pathname === '/v1/api-keys/current' && req.method === 'GET') {
      const isExhausted = mockState.accountMode === 'key_budget_exhausted';
      const isDisabled = mockState.accountMode === 'disabled_key';
      sendJson(res, 200, {
        api_key: {
          id: 'key_mock_001',
          name: 'workbench-desktop',
          prefix: 'brz_TEST-001',
          status: isDisabled ? 'disabled' : 'active',
          credit_limit: isExhausted ? 100 : 5000,
          credit_used: isExhausted ? 100 : 42.5,
          credit_reserved: 0,
          credit_remaining: isExhausted ? 0 : 4957.5,
        },
      });
      return;
    }

    // GET /v1/balance
    if (pathname === '/v1/balance' && req.method === 'GET') {
      const bal = mockState.accountMode === 'zero_balance' ? 0 : mockState.balance;
      sendJson(res, 200, {
        balance: bal,
        balance_millicredits: Math.round(bal * 1000),
        settlement_pending: false,
        settlement_interval_seconds: 60,
        topups: [
          {
            topup_id: 'top_001',
            amount: 16667,
            status: 'succeeded',
            created_at: '2026-12-01T00:00:00Z',
          },
        ],
      });
      return;
    }

    // GET /v1/entitlements
    if (pathname === '/v1/entitlements' && req.method === 'GET') {
      sendJson(res, 200, {
        plan_code: 'creator',
        status: 'active',
        billing_interval: 'monthly',
        cancel_at_period_end: false,
        current_period_start: '2026-12-01T00:00:00Z',
        current_period_end: '2027-01-01T00:00:00Z',
        monthly_creative_credits: 10000,
        saved_voice_limit: 20,
        saved_project_limit: 10,
        max_concurrent_generations: 5,
        studio_long_form_access: true,
        commercial_use_allowed: true,
      });
      return;
    }

    // GET /v1/models
    if (pathname === '/v1/models' && req.method === 'GET') {
      sendJson(res, 200, [
        {
          model_id: 'breeze-tts-2',
          name: 'Breeze TTS 2',
          description: 'Bilingual EN/ZH flagship model',
          languages: [
            { language_id: 'zh', name: 'Chinese' },
            { language_id: 'en', name: 'English' },
          ],
        },
      ]);
      return;
    }

    // GET /v1/voices
    if (pathname === '/v1/voices' && req.method === 'GET') {
      const voiceType = url.searchParams.get('voice_type') || 'all';
      const search = (url.searchParams.get('search') || '').toLowerCase();
      const accent = url.searchParams.get('accent') || '';
      let list = Array.from(mockState.voices.values());
      if (voiceType === 'default') {
        list = list.filter((v) => v.voice_type === 'default');
      } else if (voiceType === 'personal') {
        list = list.filter((v) => v.voice_type === 'personal');
      }
      if (search) {
        list = list.filter(
          (v) =>
            v.name.toLowerCase().includes(search) ||
            v.voice_id.toLowerCase().includes(search) ||
            (v.description || '').toLowerCase().includes(search),
        );
      }
      if (accent) {
        list = list.filter((v) => v.accent === accent);
      }
      sendJson(res, 200, {
        voices: list,
        has_more: false,
        next_page_token: null,
        total: list.length,
        page: 1,
        page_size: 50,
      });
      return;
    }

    // POST /v1/voice-previews/design
    if (pathname === '/v1/voice-previews/design' && req.method === 'POST') {
      const body = JSON.parse(rawBody.toString('utf8'));
      const count = body.preview_count || 1;
      const previews = [];
      for (let i = 0; i < count; i++) {
        const gvid = `gvi_design_${++mockState.previewSeq}`;
        previews.push({
          generated_voice_id: gvid,
          audio_base_64: TEST_WAV.toString('base64'),
          media_type: 'audio/wav',
          duration_secs: 1.2,
        });
      }
      sendJson(res, 200, {
        previews,
        text: body.text || '试听文本',
        usage: {
          text_characters: 10,
          cjk_characters: 10,
          other_characters: 0,
          billable_units: 20,
        },
      });
      return;
    }

    // POST /v1/voice-previews/clone
    if (pathname === '/v1/voice-previews/clone' && req.method === 'POST') {
      const gvid = `gvi_clone_${++mockState.previewSeq}`;
      sendJson(res, 200, {
        generated_voice_id: gvid,
        requires_verification: false,
        usage: {
          text_characters: 12,
          cjk_characters: 12,
          other_characters: 0,
          billable_units: 24,
        },
      });
      return;
    }

    // GET /v1/voice-previews/:gvid/stream
    const streamMatch = pathname.match(/^\/v1\/voice-previews\/([^/]+)\/stream$/);
    if (streamMatch && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.end(TEST_WAV);
      return;
    }

    // POST /v1/voice-previews/:gvid/save
    const saveMatch = pathname.match(/^\/v1\/voice-previews\/([^/]+)\/save$/);
    if (saveMatch && req.method === 'POST') {
      const body = JSON.parse(rawBody.toString('utf8'));
      const voiceId = `voc_saved_${++mockState.voiceSeq}`;
      const record = {
        voice_id: voiceId,
        name: body.voice_name || `Saved ${voiceId}`,
        origin: saveMatch[1].includes('clone') ? 'cloned' : 'generated',
        voice_type: 'personal',
        tags: body.tags || [],
        is_favorited: false,
        preview_url: null,
        description: body.voice_description || null,
        language_code: body.language_code || 'zh',
        gender: body.gender || null,
        age: body.age || null,
        tone: body.tone || [],
        accent: body.accent || null,
        created_at_unix: Math.floor(Date.now() / 1000),
      };
      mockState.voices.set(voiceId, record);
      sendJson(res, 200, record);
      return;
    }

    // PATCH /v1/voices/:voiceId
    const voiceMatch = pathname.match(/^\/v1\/voices\/([^/]+)$/);
    if (voiceMatch && req.method === 'PATCH') {
      const vid = decodeURIComponent(voiceMatch[1]);
      const rawStr = rawBody.toString('utf8');
      const nameMatch = rawStr.match(/name="name"\r\n\r\n([^\r\n]+)/);
      if (nameMatch) {
        mockState.renamedVoices.set(vid, nameMatch[1]);
        const existing = mockState.voices.get(vid);
        if (existing) existing.name = nameMatch[1];
      }
      sendJson(res, 200, mockState.voices.get(vid) || { voice_id: vid, name: 'renamed' });
      return;
    }

    // DELETE /v1/voices/:voiceId
    if (voiceMatch && req.method === 'DELETE') {
      const vid = decodeURIComponent(voiceMatch[1]);
      mockState.voices.delete(vid);
      mockState.deletedVoiceIds.push(vid);
      sendJson(res, 200, { deleted: true });
      return;
    }

    // POST /v1/text-to-speech/:voiceId(/with-timestamps)?
    const ttsMatch = pathname.match(/^\/v1\/text-to-speech\/([^/]+)(\/with-timestamps)?$/);
    if (ttsMatch && req.method === 'POST') {
      mockState.ttsCallCount += 1;
      if (mockState.ttsMode === 'tts_402') {
        sendJson(res, 402, {
          ok: false,
          code: 'BILLING_INSUFFICIENT_CREDITS',
          detail: 'Insufficient credits.',
          error: 'Insufficient credits.',
        });
        return;
      }
      if (mockState.ttsMode === 'fail_second_tts' && mockState.ttsCallCount >= 2) {
        sendJson(res, 502, {
          ok: false,
          code: 'GENERATION_FAILED',
          detail: 'Simulated mid-batch failure',
          error: 'Simulated mid-batch failure',
        });
        return;
      }

      const body = JSON.parse(rawBody.toString('utf8'));
      // Enforce official additionalProperties: false contract!
      const allowedTop = new Set(['text', 'model_id', 'language_code', 'instructions', 'voice_settings']);
      for (const k of Object.keys(body)) {
        if (!allowedTop.has(k)) {
          sendJson(res, 422, {
            ok: false,
            code: 'VALIDATION_ERROR',
            detail: `Unexpected field: ${k}`,
            error: `Unexpected field: ${k}`,
          });
          return;
        }
      }
      if (body.voice_settings) {
        const allowedVs = new Set(['guidance_scale', 'speed', 'volume', 'use_speaker_boost']);
        for (const k of Object.keys(body.voice_settings)) {
          if (!allowedVs.has(k)) {
            sendJson(res, 422, {
              ok: false,
              code: 'VALIDATION_ERROR',
              detail: `Unexpected voice_settings field: ${k}`,
              error: `Unexpected voice_settings field: ${k}`,
            });
            return;
          }
        }
      }

      if (ttsMatch[2] === '/with-timestamps') {
        sendJson(res, 200, {
          audio_base64: TEST_WAV.toString('base64'),
          content_type: 'audio/wav',
          word_timestamps: [
            { index: 0, word: '你好，', start: 0.0, end: 0.45 },
            { index: 1, word: '欢迎使用云端语音。', start: 0.45, end: 1.15 },
          ],
        });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'x-request-id': 'req_tts_raw_01',
      });
      res.end(TEST_WAV);
      return;
    }

    sendJson(res, 404, {
      ok: false,
      code: 'RESOURCE_NOT_FOUND',
      detail: `Mock route not found: ${req.method} ${pathname}`,
      error: `Mock route not found: ${req.method} ${pathname}`,
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

before(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-breeze-cloud-test-'));
  for (const sub of ['runtime', 'storage', 'data', 'temp', 'bundles', 'browsers', 'logs']) {
    fs.mkdirSync(path.join(tempRoot, sub), { recursive: true });
  }
  process.env.RUNTIME_ROOT = path.join(tempRoot, 'runtime');
  process.env.DISABLE_LOCAL_AUTH = 'true';
  process.env.ALLOW_CUSTOM_PROVIDER_URLS = 'true';
  process.env.STORAGE_DIR = path.join(tempRoot, 'storage');
  process.env.DATA_DIR = path.join(tempRoot, 'data');
  process.env.TEMP_DIR = path.join(tempRoot, 'temp');
  process.env.BUNDLES_DIR = path.join(tempRoot, 'bundles');
  process.env.BROWSERS_DIR = path.join(tempRoot, 'browsers');
  process.env.LOGS_DIR = path.join(tempRoot, 'logs');
  process.env.BREEZE_API_KEY = '';
  process.env.BREEZE_API_BASE = 'https://api.breeze.blue';

  const mock = await createMockBreezeServer();
  mockServer = mock.server;
  mockBaseUrl = mock.baseUrl;

  const [{ createApp }, dbMod] = await Promise.all([
    import('../dist/index.js'),
    import('../dist/db.js'),
  ]);
  db = dbMod.db;
  const app = createApp();
  apiServer = http.createServer(app);
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const addr = apiServer.address();
  apiBaseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (apiServer) await new Promise((r) => apiServer.close(r));
  if (mockServer) await new Promise((r) => mockServer.close(r));
  try {
    db?.close();
  } catch {
    // ignore
  }
  if (tempRoot && fs.existsSync(tempRoot)) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows SQLite handle release race
    }
  }
});

async function apiJson(route, init = {}) {
  const resp = await fetch(`${apiBaseUrl}${route}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const data = await resp.json();
  return { status: resp.status, data };
}

async function uploadWavAsset(name) {
  const initRes = await apiJson('/api/video-projects/proj_default/assets', {
    method: 'POST',
    body: JSON.stringify({ kind: 'audio', name, mimeType: 'audio/wav' }),
  });
  assert.equal(initRes.status, 201);
  // Rewrite uploadUrl origin to ephemeral test apiBaseUrl so a live local server on :3001 never intercepts PUT
  const parsedUpload = new URL(initRes.data.uploadUrl);
  const targetUploadUrl = `${apiBaseUrl}${parsedUpload.pathname}${parsedUpload.search}`;
  const putResp = await fetch(targetUploadUrl, {
    method: 'PUT',
    body: TEST_WAV,
  });
  assert.equal(putResp.status, 200);
  const doneRes = await apiJson(
    `/api/video-projects/proj_default/assets/${initRes.data.assetId}/complete`,
    { method: 'POST', body: '{}' },
  );
  assert.equal(doneRes.status, 200);
  return doneRes.data.asset;
}

test('1. Breeze Cloud status unconfigured -> save/verify -> wallet & entitlements -> clear', async () => {
  const st0 = await apiJson('/api/breeze-cloud/status');
  assert.equal(st0.status, 200);
  assert.equal(st0.data.status, 'unconfigured');
  assert.equal(st0.data.loggedIn, false);

  // Reject malformed key with whitespace
  const badKey = await apiJson('/api/breeze-cloud/config', {
    method: 'PUT',
    body: JSON.stringify({ apiKey: 'brz_has space', baseUrl: mockBaseUrl }),
  });
  assert.equal(badKey.status, 400);

  // Save valid key & verify against mock Breeze server
  const saved = await apiJson('/api/breeze-cloud/config', {
    method: 'PUT',
    body: JSON.stringify({
      apiKey: 'brz_valid_test_key_9999',
      baseUrl: mockBaseUrl,
      defaultModel: 'breeze-tts-2',
      defaultVoiceId: 'voc_official_zh_01',
      verify: true,
    }),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.saved, true);
  assert.equal(saved.data.verified, true);
  assert.equal(saved.data.status.status, 'authenticated');
  assert.equal(saved.data.status.loggedIn, true);
  assert.equal(saved.data.status.readyToGenerate, true);
  assert.equal(saved.data.status.balance.balance, 12500.5);
  assert.equal(saved.data.status.entitlements.planCode, 'creator');
  assert.equal(saved.data.status.entitlements.savedVoiceLimit, 20);
  assert.equal(saved.data.status.apiKeyInfo.name, 'workbench-desktop');
  assert.ok(saved.data.status.config.maskedApiKey.includes('****'));

  // Test error states mirroring HeyGen
  mockState.accountMode = 'invalid_401';
  const st401 = await apiJson('/api/breeze-cloud/status');
  assert.equal(st401.data.status, 'invalid_or_expired');
  assert.equal(st401.data.loggedIn, false);

  mockState.accountMode = 'forbidden_403';
  const st403 = await apiJson('/api/breeze-cloud/status');
  assert.equal(st403.data.status, 'forbidden');

  mockState.accountMode = 'zero_balance';
  const stZero = await apiJson('/api/breeze-cloud/status');
  assert.equal(stZero.data.status, 'insufficient_balance');
  assert.equal(stZero.data.loggedIn, true);
  assert.equal(stZero.data.readyToGenerate, false);

  mockState.accountMode = 'key_budget_exhausted';
  const stBudget = await apiJson('/api/breeze-cloud/status');
  assert.equal(stBudget.data.status, 'key_budget_exceeded');
  assert.equal(stBudget.data.loggedIn, true);
  assert.equal(stBudget.data.readyToGenerate, false);

  mockState.accountMode = 'rate_limit_429';
  const st429 = await apiJson('/api/breeze-cloud/status');
  assert.equal(st429.data.status, 'query_failed');
  assert.ok(st429.data.message.includes('5s'));

  mockState.accountMode = 'ok';
});

test('2. Preflight exact official metering formula (你好世界hello = 13 units = 1.3 credits)', async () => {
  const pf = await apiJson(
    `/api/breeze-cloud/preflight?text=${encodeURIComponent('你好世界hello')}`,
  );
  assert.equal(pf.status, 200);
  assert.equal(pf.data.ready, true);
  assert.equal(pf.data.textCharacters, 9);
  assert.equal(pf.data.cjkCharacters, 4);
  assert.equal(pf.data.otherCharacters, 5);
  assert.equal(pf.data.billableUnits, 13);
  assert.equal(pf.data.estimatedCredits, 1.3);
});

test('3. Voice Library browsing, Cloud Voice Design preview -> save -> delete', async () => {
  const lib = await apiJson('/api/breeze-cloud/voices?voiceType=default&accent=mandarin_sichuan');
  assert.equal(lib.status, 200);
  assert.equal(lib.data.voices.length, 1);
  assert.equal(lib.data.voices[0].voiceId, 'voc_official_zh_02');

  const design = await apiJson('/api/breeze-cloud/voices/design-preview', {
    method: 'POST',
    body: JSON.stringify({
      voiceDescription: '一位温暖沉稳的中文播客男声',
      text: '大家好，欢迎收听今天的节目。',
      previewCount: 2,
      guidanceScale: 4.0,
    }),
  });
  assert.equal(design.status, 200);
  assert.equal(design.data.previews.length, 2);
  assert.ok(design.data.previews[0].audioDataUrl.startsWith('data:audio/wav;base64,'));

  const saved = await apiJson('/api/breeze-cloud/voices/save', {
    method: 'POST',
    body: JSON.stringify({
      generatedVoiceId: design.data.previews[0].generatedVoiceId,
      voiceName: '我的设计男声',
      languageCode: 'zh',
    }),
  });
  assert.equal(saved.status, 201);
  const newVoiceId = saved.data.voice.voiceId;
  assert.ok(newVoiceId.startsWith('voc_saved_'));

  const del = await apiJson(`/api/breeze-cloud/voices/${encodeURIComponent(newVoiceId)}`, {
    method: 'DELETE',
  });
  assert.equal(del.status, 200);
  assert.equal(del.data.deleted, true);
  assert.ok(mockState.deletedVoiceIds.includes(newVoiceId));
});

test('4. Cloud TTS synthesis respects strict schema, normalizes audio tags, produces word-timestamp captions, and surfaces 402 errors', async () => {
  mockState.requests = [];
  const res = await apiJson('/api/video-projects/proj_default/narrations', {
    method: 'POST',
    body: JSON.stringify({
      text: '[清嗓子] 你好，欢迎使用云端语音。(laugh)',
      engine: 'breeze-api',
      cloudVoiceId: 'voc_official_zh_01',
      cloudModelId: 'breeze-tts-2',
      languageCode: 'zh',
      instruction: '语气亲切自然',
      cfgScale: 4.0,
      speed: 1.1,
      volume: 1.0,
      useSpeakerBoost: true,
      withTimestamps: true,
      paragraphPauseMs: 0,
      normalizeLoudness: false,
    }),
  });
  assert.equal(res.status, 201, `Unexpected response: ${JSON.stringify(res.data)}`);
  assert.equal(res.data.provider, 'breeze-cloud (breeze-tts-2)');
  assert.ok(res.data.captions.length >= 1);

  const ttsReq = mockState.requests.find((r) =>
    r.path.includes('/v1/text-to-speech/voc_official_zh_01/with-timestamps'),
  );
  assert.ok(ttsReq, 'Expected call to /v1/text-to-speech/{voice_id}/with-timestamps');
  assert.equal(ttsReq.apiKey, 'brz_valid_test_key_9999');
  const parsedBody = JSON.parse(ttsReq.bodyText);
  assert.ok(parsedBody.text.includes('[清嗓]'), 'Should normalize [清嗓子] -> [清嗓]');
  assert.ok(parsedBody.text.includes('(laughs)'), 'Should normalize (laugh) -> (laughs)');
  assert.equal(parsedBody.voice_settings.guidance_scale, 4.0);
  assert.equal(parsedBody.voice_settings.speed, 1.1);

  // Verify 402 error propagates honestly (NOT silently falling back to ffmpeg tone!)
  mockState.ttsMode = 'tts_402';
  const err402 = await apiJson('/api/video-projects/proj_default/narrations', {
    method: 'POST',
    body: JSON.stringify({
      text: '测试余额不足拦截',
      engine: 'breeze-api',
      cloudVoiceId: 'voc_official_zh_01',
    }),
  });
  assert.equal(err402.status, 402);
  assert.equal(err402.data.errorCode, 'BILLING_INSUFFICIENT_CREDITS');
  mockState.ttsMode = 'ok';
});

test('5. Scheme B Kaikou Cloud Blind Audition: temp save -> same-script audition -> auto-delete losers & rename winner', async () => {
  const refA = await uploadWavAsset('ref_chat.wav');
  const refB = await uploadWavAsset('ref_explain.wav');

  mockState.deletedVoiceIds = [];
  mockState.renamedVoices.clear();

  const aud = await apiJson('/api/kaikou/audition', {
    method: 'POST',
    body: JSON.stringify({
      projectId: 'proj_default',
      engine: 'breeze-api',
      languageCode: 'zh',
      auditionText: '这是一段用来盲听对比的相同文案。',
      refs: [
        { sceneKey: 'chat', label: '日常聊天', assetId: refA.id, refText: '日常参考文本' },
        { sceneKey: 'explain', label: '知识讲解', assetId: refB.id, refText: '讲解参考文本' },
      ],
    }),
  });
  assert.equal(aud.status, 200, `Unexpected audition error: ${JSON.stringify(aud.data)}`);
  assert.equal(aud.data.candidates.length, 2);
  const [winner, loser] = aud.data.candidates;
  assert.ok(winner.cloudVoiceId, 'Winner should carry temporary cloudVoiceId');
  assert.ok(loser.cloudVoiceId, 'Loser should carry temporary cloudVoiceId');

  // Save winner and discard loser
  const saveRes = await apiJson('/api/kaikou/voices', {
    method: 'POST',
    body: JSON.stringify({
      projectId: 'proj_default',
      name: '我的云端主力音色',
      sceneLabel: winner.sceneLabel,
      refAssetId: winner.refAssetId,
      refText: winner.refText,
      auditionAssetId: winner.auditionAssetId,
      breezeCloudVoiceId: winner.cloudVoiceId,
      discardCloudVoiceIds: [loser.cloudVoiceId],
    }),
  });
  assert.equal(saveRes.status, 201);
  assert.equal(saveRes.data.voice.breezeCloudVoiceId, winner.cloudVoiceId);
  assert.deepEqual(saveRes.data.discardedCloudVoiceIds, [loser.cloudVoiceId]);
  assert.ok(
    mockState.deletedVoiceIds.includes(loser.cloudVoiceId),
    'Loser temp cloud voice must be auto-deleted on Breeze Cloud',
  );
  assert.equal(
    mockState.renamedVoices.get(winner.cloudVoiceId),
    '我的云端主力音色',
    'Winner cloud voice should be renamed cleanly',
  );

  // Verify local-only saved voice can be synced to cloud on demand
  const localSave = await apiJson('/api/kaikou/voices', {
    method: 'POST',
    body: JSON.stringify({
      projectId: 'proj_default',
      name: '旧本地音色',
      sceneLabel: '日常',
      refAssetId: refA.id,
      refText: '本地文本',
    }),
  });
  assert.equal(localSave.status, 201);
  assert.equal(localSave.data.voice.breezeCloudVoiceId, null);

  const synced = await apiJson(`/api/kaikou/voices/${localSave.data.voice.id}/sync-cloud`, {
    method: 'POST',
    body: JSON.stringify({ languageCode: 'zh' }),
  });
  assert.equal(synced.status, 200);
  assert.ok(synced.data.breezeCloudVoiceId.startsWith('voc_saved_'));

  // Verify mid-audition failure rolls back created temporary cloud voices
  mockState.ttsCallCount = 0;
  mockState.ttsMode = 'fail_second_tts';
  mockState.deletedVoiceIds = [];
  const failAud = await apiJson('/api/kaikou/audition', {
    method: 'POST',
    body: JSON.stringify({
      projectId: 'proj_default',
      engine: 'breeze-api',
      languageCode: 'zh',
      auditionText: '测试失败自动回滚。',
      refs: [
        { sceneKey: 'chat', label: '日常聊天', assetId: refA.id, refText: '文本1' },
        { sceneKey: 'explain', label: '知识讲解', assetId: refB.id, refText: '文本2' },
      ],
    }),
  });
  assert.equal(failAud.status, 502);
  assert.equal(
    mockState.deletedVoiceIds.length,
    2,
    'All temp cloud voices created before failure must be rolled back',
  );
  mockState.ttsMode = 'ok';
});
