import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

function parseMultipartFile(rawBuf, contentTypeHeader) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentTypeHeader || '');
  if (!match) return null;
  const boundary = match[1] || match[2];
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');

  let pos = rawBuf.indexOf(delimiter);
  while (pos !== -1) {
    const afterDelim = pos + delimiter.length;
    if (rawBuf.subarray(afterDelim, afterDelim + 2).equals(Buffer.from('--'))) {
      break;
    }
    let partStart = afterDelim;
    if (rawBuf.subarray(partStart, partStart + 2).equals(Buffer.from('\r\n'))) {
      partStart += 2;
    }
    const headerEnd = rawBuf.indexOf(headerSep, partStart);
    if (headerEnd === -1) break;

    const headerText = rawBuf.subarray(partStart, headerEnd).toString('utf8');
    const bodyStart = headerEnd + headerSep.length;
    const nextDelim = rawBuf.indexOf(delimiter, bodyStart);
    if (nextDelim === -1) break;

    // Strip trailing \r\n before boundary
    let bodyEnd = nextDelim;
    if (rawBuf.subarray(bodyEnd - 2, bodyEnd).equals(Buffer.from('\r\n'))) {
      bodyEnd -= 2;
    }
    const fileBytes = rawBuf.subarray(bodyStart, bodyEnd);

    if (/name="file"/i.test(headerText) || /filename=/i.test(headerText)) {
      const fnMatch = /filename="([^"]*)"/i.exec(headerText);
      const ctMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
      return {
        filename: fnMatch ? fnMatch[1] : 'upload.bin',
        contentType: ctMatch ? ctMatch[1].trim() : 'application/octet-stream',
        sizeBytes: fileBytes.length,
        sha256: crypto.createHash('sha256').update(fileBytes).digest('hex'),
      };
    }
    pos = nextDelim;
  }
  return null;
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function defaultScenario() {
  return {
    validKeys: null, // null => accept any non-empty X-Api-Key unless mode forces 401
    usersMeMode: 'wallet', // wallet | subscription | usage_based | 401 | 403 | 429 | 500 | timeout
    walletBalance: 12.5,
    walletCurrency: 'usd',
    autoReload: false,
    subscriptionPlan: 'creator',
    premiumCreditsRemaining: 240,
    premiumCreditsResetsAt: Math.floor(Date.now() / 1000) + 15 * 86400,
    addOnCreditsRemaining: 30,
    usageSpendingUsd: 4.2,
    usageCapUsd: 50.0,
    retryAfterSec: 1,
    timeoutDelayMs: 8000,
    errorRequestId: null,

    apiKeysSelfMode: 'ok', // ok | 401 | 403 | 500
    scopeMode: 'full', // full | read_only | custom
    scopes: ['avatar:generate', 'assets:write', 'user:read'],
    expiresAt: null,

    assetsMode: 'ok', // ok | 413 | 429 | 500
    assetsFailFirstN: 0,

    avatarSubmitMode: 'ok', // ok | 400 | 402 | 429 | 500
    avatarSubmitFailFirstN: 0,
    avatarSubmitFailStatus: 429,
    avatarSubmitRetryAfter: '0',

    pollsBeforeComplete: 2,
    videoTerminalStatus: 'completed', // completed | failed | hang
    videoFailureCode: 'render_failed',
    videoFailureMessage: 'Mock avatar render error',
    videoDuration: 4.0,

    singleUseCdn: false,
    cdnFixturePath: null,
    cdnFixtureResolver: null,
  };
}

export async function createMockHeyGenServer(initialFixturePath = null) {
  let seq = 0;
  let assetSeq = 0;
  let videoSeq = 0;
  let assetAttempts = 0;
  let avatarSubmitAttempts = 0;

  let scenario = defaultScenario();
  if (initialFixturePath) {
    scenario.cdnFixturePath = initialFixturePath;
  }

  const requests = [];
  const uploadedAssets = new Map();
  const videos = new Map();
  const activeTimeouts = new Set();

  function nextReqId(override = null) {
    seq += 1;
    return override || `mock-req-${seq}`;
  }

  function sendJson(res, statusCode, payload, extraHeaders = {}, overrideReqId = null) {
    const reqId = nextReqId(overrideReqId);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'X-HeyGen-Request-Id': reqId,
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  function sendError(res, statusCode, code, message, extraHeaders = {}) {
    const reqId = scenario.errorRequestId || nextReqId();
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'X-HeyGen-Request-Id': reqId,
      ...extraHeaders,
    });
    res.end(
      JSON.stringify({
        error: {
          code,
          message,
          request_id: reqId,
        },
      }),
    );
  }

  function checkApiKey(req) {
    const raw = req.headers['x-api-key'];
    const apiKey = typeof raw === 'string' ? raw.trim() : '';
    if (!apiKey) return { ok: false, apiKey: '' };
    if (Array.isArray(scenario.validKeys) && scenario.validKeys.length > 0) {
      return { ok: scenario.validKeys.includes(apiKey), apiKey };
    }
    return { ok: true, apiKey };
  }

  let baseUrl = '';

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const contentType = String(req.headers['content-type'] || '');
    const rawBody = await readRawBody(req);

    let bodyJson = null;
    let multipartFile = null;
    if (contentType.includes('application/json') && rawBody.length > 0) {
      try {
        bodyJson = JSON.parse(rawBody.toString('utf8'));
      } catch {
        bodyJson = null;
      }
    } else if (contentType.includes('multipart/form-data') && rawBody.length > 0) {
      multipartFile = parseMultipartFile(rawBody, contentType);
    }

    const record = {
      id: requests.length + 1,
      method,
      path: pathname,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
      headers: { ...req.headers },
      contentType,
      bodyBytes: rawBody.length,
      bodyJson,
      multipartFile,
      timestamp: new Date().toISOString(),
    };
    requests.push(record);

    // CDN Asset or Video Download (no X-Api-Key required on signed CDN URL)
    if (method === 'GET' && pathname.startsWith('/mock-cdn/video/')) {
      const filename = pathname.slice('/mock-cdn/video/'.length);
      const videoId = filename.replace(/\.mp4$/i, '');
      const job = videos.get(videoId);
      const token = parsedUrl.searchParams.get('token');
      if (!job || !token || token !== job.token) {
        sendError(res, 403, 'invalid_token', 'Signed CDN token is invalid or missing');
        return;
      }
      if (scenario.singleUseCdn && job.cdnFetchCount >= 1) {
        sendError(res, 410, 'signed_url_expired', 'Signed video_url has expired');
        return;
      }
      job.cdnFetchCount += 1;

      const resolvedFixture =
        typeof scenario.cdnFixtureResolver === 'function'
          ? scenario.cdnFixtureResolver(videoId, job)
          : scenario.cdnFixturePath;

      if (!resolvedFixture || !fs.existsSync(resolvedFixture)) {
        sendError(res, 500, 'missing_fixture', 'Mock CDN fixture MP4 missing');
        return;
      }

      const bytes = fs.readFileSync(resolvedFixture);
      const reqId = nextReqId();
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(bytes.length),
        'X-HeyGen-Request-Id': reqId,
      });
      res.end(bytes);
      return;
    }

    if (method === 'GET' && pathname.startsWith('/mock-cdn/assets/')) {
      const assetId = pathname.slice('/mock-cdn/assets/'.length);
      const asset = uploadedAssets.get(assetId);
      if (!asset) {
        sendError(res, 404, 'not_found', 'Mock asset not found');
        return;
      }
      const reqId = nextReqId();
      res.writeHead(200, {
        'Content-Type': asset.mime_type || 'application/octet-stream',
        'X-HeyGen-Request-Id': reqId,
      });
      res.end(Buffer.from('mock-asset-ok'));
      return;
    }

    // All /v3/* endpoints require X-Api-Key
    const auth = checkApiKey(req);
    if (!auth.ok) {
      sendError(res, 401, 'invalid_api_key', 'Invalid or missing X-Api-Key');
      return;
    }

    // GET /v3/users/me
    if (method === 'GET' && pathname === '/v3/users/me') {
      const mode = scenario.usersMeMode;
      if (mode === '401') {
        sendError(res, 401, 'invalid_api_key', 'API key invalid or revoked');
        return;
      }
      if (mode === '403') {
        sendError(res, 403, 'forbidden', 'Account lacks access');
        return;
      }
      if (mode === '429') {
        sendError(res, 429, 'rate_limited', 'Rate limit exceeded', {
          'Retry-After': String(scenario.retryAfterSec ?? 1),
          'X-RateLimit-Remaining': '0',
        });
        return;
      }
      if (mode === '500') {
        sendError(res, 500, 'internal_error', 'Mock upstream 500 on /v3/users/me');
        return;
      }
      if (mode === 'timeout') {
        const t = setTimeout(() => {
          activeTimeouts.delete(t);
          if (!res.writableEnded) {
            sendJson(res, 200, {
              error: null,
              data: {
                username: 'e2e_timeout_late',
                billing_type: 'wallet',
                wallet: {
                  remaining_balance: 10,
                  currency: 'usd',
                },
              },
            });
          }
        }, scenario.timeoutDelayMs);
        activeTimeouts.add(t);
        res.on('close', () => {
          clearTimeout(t);
          activeTimeouts.delete(t);
        });
        return;
      }

      if (mode === 'subscription') {
        sendJson(res, 200, {
          error: null,
          data: {
            username: 'e2e_sub_user',
            email: 'sub@example.com',
            first_name: 'E2E',
            last_name: 'Subscriber',
            billing_type: 'subscription',
            plan: scenario.subscriptionPlan,
            subscription_plan: scenario.subscriptionPlan,
            credits: {
              premium_credits: {
                remaining: scenario.premiumCreditsRemaining,
                resets_at: scenario.premiumCreditsResetsAt,
              },
              add_on_credits: {
                remaining: scenario.addOnCreditsRemaining,
              },
            },
          },
        });
        return;
      }

      if (mode === 'usage_based') {
        sendJson(res, 200, {
          error: null,
          data: {
            username: 'e2e_usage_user',
            email: 'usage@example.com',
            first_name: 'E2E',
            last_name: 'Usage',
            billing_type: 'usage_based',
            wallet: null,
            subscription: null,
            usage_based: {
              spending_current_usd: scenario.usageSpendingUsd,
              spending_cap_usd: scenario.usageCapUsd,
            },
          },
        });
        return;
      }

      // Default: wallet
      sendJson(res, 200, {
        error: null,
        data: {
          username: 'e2e_wallet_user',
          email: 'wallet@example.com',
          first_name: 'E2E',
          last_name: 'Wallet',
          billing_type: 'wallet',
          remaining_balance: scenario.walletBalance,
          currency: scenario.walletCurrency,
          auto_reload: scenario.autoReload,
          wallet: {
            remaining_balance: scenario.walletBalance,
            currency: scenario.walletCurrency,
            auto_reload: scenario.autoReload,
          },
        },
      });
      return;
    }

    // GET /v3/api_keys/self
    if (method === 'GET' && pathname === '/v3/api_keys/self') {
      const mode = scenario.apiKeysSelfMode;
      if (mode === '401') {
        sendError(res, 401, 'invalid_api_key', 'Invalid API key on /v3/api_keys/self');
        return;
      }
      if (mode === '403') {
        sendError(res, 403, 'forbidden', 'Forbidden on /v3/api_keys/self');
        return;
      }
      if (mode === '500') {
        sendError(res, 500, 'internal_error', 'Mock 500 on /v3/api_keys/self');
        return;
      }
      sendJson(res, 200, {
        error: null,
        data: {
          name: 'E2E Mock Key',
          scope_mode: scenario.scopeMode,
          scopes: scenario.scopes,
          expires_at: scenario.expiresAt,
        },
      });
      return;
    }

    // POST /v3/assets
    if (method === 'POST' && pathname === '/v3/assets') {
      if (scenario.scopeMode === 'read_only') {
        sendError(res, 403, 'insufficient_api_key_scope', 'Read-only API key cannot upload assets');
        return;
      }
      assetAttempts += 1;
      if (scenario.assetsFailFirstN > 0 && assetAttempts <= scenario.assetsFailFirstN) {
        sendError(res, 429, 'rate_limited', 'Transient upload rate limit', { 'Retry-After': '0' });
        return;
      }
      if (scenario.assetsMode === '413') {
        sendError(res, 413, 'payload_too_large', 'Uploaded asset exceeds size limit');
        return;
      }
      if (scenario.assetsMode === '429') {
        sendError(res, 429, 'rate_limited', 'Asset upload rate limited', { 'Retry-After': '1' });
        return;
      }
      if (scenario.assetsMode === '500') {
        sendError(res, 500, 'internal_error', 'Mock 500 on /v3/assets');
        return;
      }

      if (!multipartFile || multipartFile.sizeBytes <= 0) {
        sendError(res, 400, 'missing_file', 'Multipart field "file" is missing or empty');
        return;
      }

      assetSeq += 1;
      const assetId = `ast_mock_${assetSeq}`;
      const assetInfo = {
        asset_id: assetId,
        url: `${baseUrl}/mock-cdn/assets/${assetId}`,
        mime_type: multipartFile.contentType,
        size_bytes: multipartFile.sizeBytes,
        sha256: multipartFile.sha256,
        filename: multipartFile.filename,
      };
      uploadedAssets.set(assetId, assetInfo);
      sendJson(res, 200, { error: null, data: assetInfo });
      return;
    }

    // POST /v3/models/avatars
    if (method === 'POST' && pathname === '/v3/models/avatars') {
      if (scenario.scopeMode === 'read_only') {
        sendError(res, 403, 'insufficient_api_key_scope', 'Read-only API key cannot submit avatar jobs');
        return;
      }
      avatarSubmitAttempts += 1;
      if (scenario.avatarSubmitFailFirstN > 0 && avatarSubmitAttempts <= scenario.avatarSubmitFailFirstN) {
        sendError(
          res,
          scenario.avatarSubmitFailStatus,
          scenario.avatarSubmitFailStatus === 429 ? 'rate_limited' : 'transient_error',
          'Transient avatar submit error',
          scenario.avatarSubmitFailStatus === 429
            ? { 'Retry-After': String(scenario.avatarSubmitRetryAfter ?? '0') }
            : {},
        );
        return;
      }
      if (scenario.avatarSubmitMode === '402') {
        sendError(res, 402, 'insufficient_credit', 'Insufficient credit or wallet balance');
        return;
      }
      if (scenario.avatarSubmitMode === '429') {
        sendError(res, 429, 'rate_limited', 'Rate limit exceeded on /v3/models/avatars', {
          'Retry-After': String(scenario.retryAfterSec ?? 1),
        });
        return;
      }
      if (scenario.avatarSubmitMode === '500') {
        sendError(res, 500, 'internal_error', 'Mock 500 on /v3/models/avatars');
        return;
      }
      if (scenario.avatarSubmitMode === '400') {
        sendError(res, 400, 'invalid_parameter', 'Mock 400 invalid avatar parameters');
        return;
      }

      if (
        (scenario.usersMeMode === 'wallet' && Number(scenario.walletBalance) <= 0) ||
        (scenario.usersMeMode === 'subscription' &&
          Number(scenario.premiumCreditsRemaining) + Number(scenario.addOnCreditsRemaining) <= 0) ||
        (scenario.usersMeMode === 'usage_based' &&
          Number(scenario.usageSpendingUsd) >= Number(scenario.usageCapUsd))
      ) {
        sendError(res, 402, 'insufficient_credit', 'Account balance or credits exhausted');
        return;
      }

      const payload = bodyJson || {};
      const validModels = ['heygen-avatar-6', 'heygen-avatar-6-turbo'];
      const validResolutions = ['1080p', '2k'];
      if (!validModels.includes(payload.model)) {
        sendError(res, 400, 'invalid_model', `Unsupported model: ${String(payload.model)}`);
        return;
      }
      if (!validResolutions.includes(payload.resolution)) {
        sendError(res, 400, 'invalid_resolution', `Unsupported resolution: ${String(payload.resolution)}`);
        return;
      }

      const refAssetId = payload.reference_images?.[0]?.asset_id;
      const audioAssetId = payload.audio?.asset_id;
      if (!refAssetId || !uploadedAssets.has(refAssetId)) {
        sendError(res, 400, 'invalid_reference_image', 'reference_images[0].asset_id missing or not uploaded');
        return;
      }
      if (!audioAssetId || !uploadedAssets.has(audioAssetId)) {
        sendError(res, 400, 'invalid_audio', 'audio.asset_id missing or not uploaded');
        return;
      }

      videoSeq += 1;
      const videoId = `vid_mock_${videoSeq}`;
      const token = crypto.randomBytes(8).toString('hex');
      videos.set(videoId, {
        videoId,
        token,
        payload,
        polls: 0,
        cdnFetchCount: 0,
      });

      sendJson(res, 202, {
        error: null,
        data: { video_id: videoId },
      });
      return;
    }

    // GET /v3/videos/:videoId
    if (method === 'GET' && pathname.startsWith('/v3/videos/')) {
      const videoId = pathname.slice('/v3/videos/'.length);
      const job = videos.get(videoId);
      if (!job) {
        sendError(res, 404, 'video_not_found', `Video ${videoId} not found`);
        return;
      }
      job.polls += 1;

      if (scenario.videoTerminalStatus === 'hang') {
        sendJson(res, 200, {
          error: null,
          data: {
            video_id: videoId,
            status: 'processing',
            video_url: null,
            duration: null,
            failure_code: null,
            failure_message: null,
          },
        });
        return;
      }

      if (job.polls < scenario.pollsBeforeComplete) {
        const intermediateStatus = job.polls === 1 ? 'pending' : 'processing';
        sendJson(res, 200, {
          error: null,
          data: {
            video_id: videoId,
            status: intermediateStatus,
            video_url: null,
            duration: null,
            failure_code: null,
            failure_message: null,
          },
        });
        return;
      }

      if (scenario.videoTerminalStatus === 'failed') {
        sendJson(res, 200, {
          error: null,
          data: {
            video_id: videoId,
            status: 'failed',
            video_url: null,
            duration: null,
            failure_code: scenario.videoFailureCode,
            failure_message: scenario.videoFailureMessage,
          },
        });
        return;
      }

      sendJson(res, 200, {
        error: null,
        data: {
          video_id: videoId,
          status: 'completed',
          video_url: `${baseUrl}/mock-cdn/video/${videoId}.mp4?token=${job.token}`,
          duration: scenario.videoDuration,
          failure_code: null,
          failure_message: null,
        },
      });
      return;
    }

    sendError(res, 404, 'unknown_endpoint', `Unhandled mock HeyGen route: ${method} ${pathname}`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    baseUrl,
    requests,
    uploadedAssets,
    videos,
    get scenario() {
      return scenario;
    },
    reset(nextScenario = {}) {
      requests.length = 0;
      uploadedAssets.clear();
      videos.clear();
      assetAttempts = 0;
      avatarSubmitAttempts = 0;
      const keepFixture = scenario.cdnFixturePath;
      scenario = {
        ...defaultScenario(),
        cdnFixturePath: keepFixture,
        ...nextScenario,
      };
    },
    updateScenario(patch = {}) {
      scenario = { ...scenario, ...patch };
    },
    assertNoLegacyPaths() {
      const legacy = requests.filter(
        (r) => r.path.startsWith('/v1/') || r.path.startsWith('/v2/'),
      );
      assert.equal(
        legacy.length,
        0,
        `Unexpected legacy HeyGen paths called: ${legacy.map((r) => `${r.method} ${r.path}`).join(', ')}`,
      );
    },
    assertAllAuthenticatedWith(expectedKey) {
      const v3Reqs = requests.filter((r) => r.path.startsWith('/v3/'));
      assert.ok(v3Reqs.length > 0, 'Expected at least one /v3/* request to mock server');
      for (const r of v3Reqs) {
        assert.equal(
          r.headers['x-api-key'],
          expectedKey,
          `Expected X-Api-Key=${expectedKey} on ${r.method} ${r.path}, got ${r.headers['x-api-key']}`,
        );
      }
    },
    assertUploadBeforeGenerate() {
      const uploadIdxs = [];
      let submitIdx = -1;
      let pollIdx = -1;
      requests.forEach((r, idx) => {
        if (r.method === 'POST' && r.path === '/v3/assets') uploadIdxs.push(idx);
        if (r.method === 'POST' && r.path === '/v3/models/avatars' && submitIdx === -1) submitIdx = idx;
        if (r.method === 'GET' && r.path.startsWith('/v3/videos/') && pollIdx === -1) pollIdx = idx;
      });
      assert.ok(uploadIdxs.length >= 2, `Expected >= 2 POST /v3/assets calls, got ${uploadIdxs.length}`);
      assert.ok(submitIdx !== -1, 'Expected POST /v3/models/avatars call');
      assert.ok(pollIdx !== -1, 'Expected GET /v3/videos/:id call');
      assert.ok(
        uploadIdxs[0] < submitIdx && uploadIdxs[1] < submitIdx,
        `Uploads [${uploadIdxs.join(',')}] must precede submit [${submitIdx}]`,
      );
      assert.ok(submitIdx < pollIdx, `Submit [${submitIdx}] must precede poll [${pollIdx}]`);
    },
    async close() {
      for (const t of activeTimeouts) clearTimeout(t);
      activeTimeouts.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
