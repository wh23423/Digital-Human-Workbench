import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CdpClient, SELECTORS } from './cdp-client.mjs';
import {
  REPO_ROOT,
  TestRuntimeHarness,
  ffprobeMedia,
  runCommand,
} from './runtime-harness.mjs';

async function withHarness(ctx, envOverrides, fn) {
  const harness = new TestRuntimeHarness({
    mockBaseUrl: ctx.mock.baseUrl,
    fixtures: ctx.fixtures,
    preferTsx: ctx.preferTsx,
  });
  try {
    await harness.startApi(envOverrides);
    return await fn(harness);
  } finally {
    await harness.cleanup();
  }
}

async function withCdp(fn) {
  const cdp = new CdpClient();
  try {
    await cdp.launch();
    return await fn(cdp);
  } finally {
    await cdp.close();
  }
}

async function saveMockConfig(harness, ctx, overrides = {}) {
  const res = await harness.request('PUT', '/api/heygen/config', {
    apiKey: 'hg_live_secret_12345678',
    baseUrl: ctx.mock.baseUrl,
    defaultModel: 'heygen-avatar-6-turbo',
    defaultResolution: '1080p',
    verify: true,
    ...overrides,
  });
  assert.equal(res.status, 200, `Save HeyGen config failed: ${res.raw}`);
  return res.json;
}

function assertMaskedKey(masked, raw) {
  assert.ok(typeof masked === 'string' && masked.length > 0, `Expected non-empty maskedApiKey, got ${masked}`);
  assert.ok(!masked.includes(raw), `Masked key must not expose raw secret`);
  assert.ok(masked.includes('*') || masked.includes('•'), `Masked key should contain * or •: ${masked}`);
}

function assertClipCounts(resJson, expectedCount) {
  const rev = resJson.revision ?? resJson.draft?.revision;
  const count = resJson.clipsGenerated ?? resJson.generatedClips?.length;
  assert.ok(Number.isInteger(rev) && rev >= 2, `Expected revision >= 2, got ${rev}`);
  assert.equal(count, expectedCount, `Expected ${expectedCount} generated clips, got ${count}`);
  assert.equal(resJson.generatedClips.length, expectedCount);
}

async function uiFillAndSaveConfig(cdp, baseUrl, apiKey) {
  await cdp.click(SELECTORS.drawerTrigger);
  await cdp.waitForSelector(SELECTORS.drawerPanel);
  await cdp.fillInput(SELECTORS.apiKeyInput, apiKey);
  if (await cdp.exists(SELECTORS.baseUrlInput)) {
    await cdp.fillInput(SELECTORS.baseUrlInput, baseUrl);
  }
  await cdp.click(SELECTORS.saveVerifyBtn);
}

export function getTier1And2Tests() {
  return [
    // =========================================================================
    // TIER 1 — F1 (6)
    // =========================================================================
    {
      id: 'T1-F1-1',
      tier: 1,
      feature: 'F1',
      title: 'Initial unconfigured status',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'unconfigured');
          assert.equal(res.json.loggedIn, false);
          assert.equal(res.json.readyToGenerate, false);
          assert.equal(res.json.config.configured, false);
          assert.equal(res.json.config.source, 'none');
          assert.equal(res.json.config.maskedApiKey, '');
          assert.equal(ctx.mock.requests.length, 0);
        });
      },
    },
    {
      id: 'T1-F1-2',
      tier: 1,
      feature: 'F1',
      title: 'Save & verify valid config (PUT /api/heygen/config)',
      async run(ctx) {
        const key = 'hg_live_secret_12345678';
        ctx.mock.reset({ validKeys: [key], usersMeMode: 'wallet', walletBalance: 12.5, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          const res = await harness.request('PUT', '/api/heygen/config', {
            apiKey: key,
            baseUrl: ctx.mock.baseUrl,
            defaultModel: 'heygen-avatar-6-turbo',
            defaultResolution: '1080p',
            verify: true,
          });
          assert.equal(res.status, 200);
          assert.equal(res.json.saved, true);
          assert.equal(res.json.verified, true);
          assert.equal(res.json.status.status, 'authenticated');
          assert.equal(res.json.status.loggedIn, true);
          assert.equal(res.json.status.config.source, 'database');
          assert.equal(res.json.status.config.configured, true);
          assert.ok(!res.raw.includes(key), 'Raw API key must never appear in PUT response');
          assertMaskedKey(res.json.status.config.maskedApiKey, key);
          ctx.mock.assertAllAuthenticatedWith(key);
          harness.assertSecretNotInLogs(key);
        });
      },
    },
    {
      id: 'T1-F1-3',
      tier: 1,
      feature: 'F1',
      title: 'Verify without saving (POST /api/heygen/verify)',
      async run(ctx) {
        const probeKey = 'hg_probe_99998888';
        ctx.mock.reset({ validKeys: [probeKey], usersMeMode: 'wallet', walletBalance: 5.0, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          const verifyRes = await harness.request('POST', '/api/heygen/verify', {
            apiKey: probeKey,
            baseUrl: ctx.mock.baseUrl,
          });
          assert.equal(verifyRes.status, 200);
          assert.equal(verifyRes.json.status, 'authenticated');
          assert.equal(verifyRes.json.loggedIn, true);
          assert.ok(!verifyRes.raw.includes(probeKey));

          const statusRes = await harness.request('GET', '/api/heygen/status');
          assert.equal(statusRes.status, 200);
          assert.equal(statusRes.json.status, 'unconfigured');
          assert.equal(statusRes.json.config.source, 'none');
        });
      },
    },
    {
      id: 'T1-F1-4',
      tier: 1,
      feature: 'F1',
      title: 'Update non-secret defaults without overwriting saved key',
      async run(ctx) {
        const key = 'hg_live_secret_12345678';
        ctx.mock.reset({ validKeys: [key], usersMeMode: 'wallet', walletBalance: 12.5 });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { apiKey: key });
          ctx.mock.requests.length = 0;

          const upd = await harness.request('PUT', '/api/heygen/config', {
            defaultModel: 'heygen-avatar-6',
            defaultResolution: '2k',
            verify: false,
          });
          assert.equal(upd.status, 200);
          assert.equal(upd.json.saved, true);
          assert.equal(upd.json.status.config.defaultModel, 'heygen-avatar-6');
          assert.equal(upd.json.status.config.defaultResolution, '2k');
          assert.equal(upd.json.status.config.configured, true);

          const st = await harness.request('GET', '/api/heygen/status');
          assert.equal(st.status, 200);
          assert.equal(st.json.status, 'authenticated');
          ctx.mock.assertAllAuthenticatedWith(key);
        });
      },
    },
    {
      id: 'T1-F1-5',
      tier: 1,
      feature: 'F1',
      title: 'Config persists across API server restart',
      async run(ctx) {
        const key = 'hg_persist_key_123456';
        ctx.mock.reset({ validKeys: [key], usersMeMode: 'wallet', walletBalance: 12.5 });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, {
            apiKey: key,
            defaultModel: 'heygen-avatar-6',
            defaultResolution: '2k',
          });
          await harness.restartApi({ HEYGEN_API_KEY: '' });

          const st = await harness.request('GET', '/api/heygen/status');
          assert.equal(st.status, 200);
          assert.equal(st.json.status, 'authenticated');
          assert.equal(st.json.config.source, 'database');
          assert.equal(st.json.config.defaultModel, 'heygen-avatar-6');
          assert.equal(st.json.config.defaultResolution, '2k');
          assertMaskedKey(st.json.config.maskedApiKey, key);
        });
      },
    },
    {
      id: 'T1-F1-6',
      tier: 1,
      feature: 'F1',
      title: 'Logout / clear config (DELETE /api/heygen/config)',
      async run(ctx) {
        const key = 'hg_live_secret_12345678';
        ctx.mock.reset({ validKeys: [key], usersMeMode: 'wallet', walletBalance: 12.5 });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { apiKey: key });
          const del = await harness.request('DELETE', '/api/heygen/config');
          assert.equal(del.status, 200);
          assert.equal(del.json.cleared, true);
          assert.equal(del.json.status.status, 'unconfigured');
          assert.equal(del.json.status.loggedIn, false);
          assert.equal(del.json.status.config.configured, false);
          assert.equal(del.json.status.config.source, 'none');

          const st = await harness.request('GET', '/api/heygen/status');
          assert.equal(st.json.status, 'unconfigured');
        });
      },
    },

    // =========================================================================
    // TIER 1 — F2 (6)
    // =========================================================================
    {
      id: 'T1-F2-1',
      tier: 1,
      feature: 'F2',
      title: 'Wallet positive balance (authenticated)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 12.5, walletCurrency: 'usd', scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'authenticated');
          assert.equal(res.json.loggedIn, true);
          assert.equal(res.json.readyToGenerate, true);
          assert.equal(res.json.account.billingType, 'wallet');
          assert.equal(res.json.account.walletBalanceUsd, 12.5);
          assert.equal(res.json.account.walletCurrency, 'usd');
          assert.equal(res.json.apiKeyInfo.scopeMode, 'full');
          ctx.mock.assertNoLegacyPaths();
        });
      },
    },
    {
      id: 'T1-F2-2',
      tier: 1,
      feature: 'F2',
      title: 'Subscription plan with positive credits (authenticated)',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'subscription',
          subscriptionPlan: 'creator',
          premiumCreditsRemaining: 240,
          addOnCreditsRemaining: 30,
          scopeMode: 'full',
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'authenticated');
          assert.equal(res.json.readyToGenerate, true);
          assert.equal(res.json.account.billingType, 'subscription');
          assert.equal(res.json.account.subscriptionPlan, 'creator');
          assert.equal(res.json.account.premiumCreditsRemaining, 240);
          assert.equal(res.json.account.addOnCreditsRemaining, 30);
        });
      },
    },
    {
      id: 'T1-F2-3',
      tier: 1,
      feature: 'F2',
      title: 'Usage-based billing (authenticated)',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'usage_based',
          usageSpendingUsd: 4.2,
          usageCapUsd: 50,
          scopeMode: 'full',
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'authenticated');
          assert.equal(res.json.readyToGenerate, true);
          assert.equal(res.json.account.billingType, 'usage_based');
          assert.equal(res.json.account.usageSpendingUsd, 4.2);
          assert.equal(res.json.account.usageCapUsd, 50);
        });
      },
    },
    {
      id: 'T1-F2-4',
      tier: 1,
      feature: 'F2',
      title: 'Read-only API key (authenticated_read_only)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 10.0, scopeMode: 'read_only' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'authenticated_read_only');
          assert.equal(res.json.loggedIn, true);
          assert.equal(res.json.readyToGenerate, false);
          assert.equal(res.json.apiKeyInfo.scopeMode, 'read_only');
          assert.ok(typeof res.json.message === 'string' && res.json.message.length > 0);
        });
      },
    },
    {
      id: 'T1-F2-5',
      tier: 1,
      feature: 'F2',
      title: 'Invalid or revoked key (401 -> invalid_or_expired)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: '401', errorRequestId: 'req_401' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'invalid_or_expired');
          assert.equal(res.json.loggedIn, false);
          assert.equal(res.json.readyToGenerate, false);
          assert.ok(res.json.errorCode);
          assert.equal(res.json.requestId, 'req_401');
        });
      },
    },
    {
      id: 'T1-F2-6',
      tier: 1,
      feature: 'F2',
      title: 'Upstream 500 failure (query_failed)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: '500', errorRequestId: 'req_500' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'query_failed');
          assert.equal(res.json.loggedIn, false);
          assert.equal(res.json.readyToGenerate, false);
          assert.equal(res.json.config.configured, true);
        });
      },
    },

    // =========================================================================
    // TIER 1 — F3 (6)
    // =========================================================================
    {
      id: 'T1-F3-1',
      tier: 1,
      feature: 'F3',
      title: 'Default preflight with healthy wallet',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 12.5, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request(
            'GET',
            '/api/heygen/preflight?durationSec=4&model=heygen-avatar-6-turbo&resolution=1080p',
          );
          assert.equal(res.status, 200);
          assert.equal(res.json.ready, true);
          assert.equal(res.json.status, 'authenticated');
          assert.equal(res.json.blockers.length, 0);
          assert.equal(res.json.estimatedDurationSec, 4);
          assert.equal(res.json.estimatedCredits, 40);
          assert.ok(Math.abs(res.json.estimatedUsd - 0.2) < 1e-6);
          assert.equal(res.json.usageSpec.apiVersion, 'v3');
          assert.equal(res.json.usageSpec.authHeader, 'X-Api-Key');
          assert.deepEqual(res.json.usageSpec.clipDurationRangeSec, { min: 2, max: 60 });
        });
      },
    },
    {
      id: 'T1-F3-2',
      tier: 1,
      feature: 'F3',
      title: 'Model & resolution pricing matrix (4 pairs)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 20.0, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const cases = [
            { model: 'heygen-avatar-6-turbo', resolution: '1080p', cr: 50, usd: 0.25 },
            { model: 'heygen-avatar-6-turbo', resolution: '2k', cr: 90, usd: 0.45 },
            { model: 'heygen-avatar-6', resolution: '1080p', cr: 100, usd: 0.5 },
            { model: 'heygen-avatar-6', resolution: '2k', cr: 145, usd: 0.725 },
          ];
          for (const c of cases) {
            const res = await harness.request(
              'GET',
              `/api/heygen/preflight?durationSec=5&model=${c.model}&resolution=${c.resolution}`,
            );
            assert.equal(res.status, 200);
            assert.equal(res.json.estimatedCredits, c.cr, `credits mismatch for ${c.model}/${c.resolution}`);
            assert.ok(
              Math.abs(res.json.estimatedUsd - c.usd) < 1e-6,
              `usd mismatch for ${c.model}/${c.resolution}: ${res.json.estimatedUsd}`,
            );
          }
          const specRes = await harness.request('GET', '/api/heygen/preflight?durationSec=5');
          assert.equal(specRes.json.usageSpec.models.length, 2);
        });
      },
    },
    {
      id: 'T1-F3-3',
      tier: 1,
      feature: 'F3',
      title: 'Whole-second ceiling rounding rule',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 10.0, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request(
            'GET',
            '/api/heygen/preflight?durationSec=4.1&model=heygen-avatar-6-turbo&resolution=1080p',
          );
          assert.equal(res.status, 200);
          assert.ok(res.json.estimatedDurationSec >= 5);
          assert.equal(res.json.estimatedCredits, 50);
          assert.ok(Math.abs(res.json.estimatedUsd - 0.25) < 1e-6);
        });
      },
    },
    {
      id: 'T1-F3-4',
      tier: 1,
      feature: 'F3',
      title: 'Unconfigured account blocks preflight',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const res = await harness.request('GET', '/api/heygen/preflight?durationSec=4');
          assert.equal(res.status, 200);
          assert.equal(res.json.ready, false);
          assert.equal(res.json.status, 'unconfigured');
          assert.ok(res.json.blockers.length >= 1);
          assert.equal(res.json.usageSpec.apiVersion, 'v3');
        });
      },
    },
    {
      id: 'T1-F3-5',
      tier: 1,
      feature: 'F3',
      title: 'Insufficient wallet balance blocks preflight',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 0.5, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request(
            'GET',
            '/api/heygen/preflight?durationSec=10&model=heygen-avatar-6&resolution=2k',
          );
          assert.equal(res.status, 200);
          assert.equal(res.json.ready, false);
          assert.ok(Math.abs(res.json.estimatedUsd - 1.45) < 1e-6);
          assert.ok(res.json.blockers.length >= 1);
        });
      },
    },
    {
      id: 'T1-F3-6',
      tier: 1,
      feature: 'F3',
      title: 'Read-only API key blocks preflight',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 10.0, scopeMode: 'read_only' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/preflight?durationSec=4');
          assert.equal(res.status, 200);
          assert.equal(res.json.ready, false);
          assert.equal(res.json.status, 'authenticated_read_only');
          assert.ok(res.json.blockers.length >= 1);
        });
      },
    },

    // =========================================================================
    // TIER 1 — F4 (6)
    // =========================================================================
    {
      id: 'T1-F4-1',
      tier: 1,
      feature: 'F4',
      title: 'End-to-end single-clip generation (channel: heygen-direct)',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          pollsBeforeComplete: 2,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            {
              channel: 'heygen-direct',
              model: 'heygen-avatar-6-turbo',
              resolution: '1080p',
              performancePrompt: 'Smile naturally',
            },
          );
          assert.equal(res.status, 200, `avatar-clips failed: ${res.raw}`);
          assertClipCounts(res.json, 1);
          assert.equal(res.json.timeline.clips[0].kind, 'avatar');
          assert.equal(res.json.timeline.clips[0].muted, true);
          assert.equal(res.json.timeline.clips[0].sourceStartFrame, 0);
          assert.notEqual(res.json.generatedClips[0].provider, 'local-ffmpeg-avatar');

          ctx.mock.assertNoLegacyPaths();
          ctx.mock.assertUploadBeforeGenerate();
          const submitReq = ctx.mock.requests.find((r) => r.method === 'POST' && r.path === '/v3/models/avatars');
          assert.equal(submitReq.bodyJson.model, 'heygen-avatar-6-turbo');
          assert.equal(submitReq.bodyJson.resolution, '1080p');
          assert.equal(submitReq.bodyJson.reference_images[0].type, 'asset_id');
          assert.equal(submitReq.bodyJson.audio.type, 'asset_id');

          const assetsRes = await harness.request('GET', `/api/video-projects/${projectId}/assets`);
          const genAsset = assetsRes.json.assets.find((a) => a.id === res.json.generatedClips[0].assetId);
          assert.ok(genAsset, 'Generated avatar asset missing in project assets');
          const probe = await ffprobeMedia(harness.resolveStorageFile(genAsset.storageKey));
          assert.ok(probe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'));
        });
      },
    },
    {
      id: 'T1-F4-2',
      tier: 1,
      feature: 'F4',
      title: 'Multi-clip draft generation (12s narration + broll -> 2 avatar clips)',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 20.0,
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft, brollAssetIds } = await harness.createDraftForProject({
            withBroll: true,
            duration: '12s',
          });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(res.status, 200, `Multi-clip generation failed: ${res.raw}`);
          assertClipCounts(res.json, 2);
          assert.notEqual(res.json.generatedClips[0].assetId, res.json.generatedClips[1].assetId);
          assert.ok(res.json.timeline.clips.some((c) => c.kind === 'broll' && c.assetId === brollAssetIds[0]));

          const submits = ctx.mock.requests.filter((r) => r.method === 'POST' && r.path === '/v3/models/avatars');
          assert.equal(submits.length, 2);
          assert.notEqual(submits[0].bodyJson.audio.asset_id, submits[1].bodyJson.audio.asset_id);
        });
      },
    },
    {
      id: 'T1-F4-3',
      tier: 1,
      feature: 'F4',
      title: 'Deterministic cache hit on identical repeat call',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          const payload = {
            channel: 'heygen-direct',
            model: 'heygen-avatar-6-turbo',
            resolution: '1080p',
            performancePrompt: 'Warm smile',
          };
          const first = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            payload,
          );
          assert.equal(first.status, 200);
          ctx.mock.requests.length = 0;

          const second = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            payload,
          );
          assert.equal(second.status, 200);
          assert.equal(second.json.generatedClips[0].cached, true);
          assert.equal(second.json.generatedClips[0].assetId, first.json.generatedClips[0].assetId);
          assert.equal(ctx.mock.requests.length, 0);
        });
      },
    },
    {
      id: 'T1-F4-4',
      tier: 1,
      feature: 'F4',
      title: 'Cache invalidation when model, resolution, or performancePrompt changes',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 20.0,
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          const first = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            {
              channel: 'heygen-direct',
              model: 'heygen-avatar-6-turbo',
              resolution: '1080p',
              performancePrompt: 'Style A',
            },
          );
          assert.equal(first.status, 200);
          ctx.mock.requests.length = 0;

          const second = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            {
              channel: 'heygen-direct',
              model: 'heygen-avatar-6',
              resolution: '2k',
              performancePrompt: 'Style A',
            },
          );
          assert.equal(second.status, 200);
          assert.equal(second.json.generatedClips[0].cached, false);
          assert.notEqual(second.json.generatedClips[0].assetId, first.json.generatedClips[0].assetId);
          const submit2 = ctx.mock.requests.find((r) => r.method === 'POST' && r.path === '/v3/models/avatars');
          assert.equal(submit2.bodyJson.model, 'heygen-avatar-6');
          assert.equal(submit2.bodyJson.resolution, '2k');

          ctx.mock.requests.length = 0;
          const third = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            {
              channel: 'heygen-direct',
              model: 'heygen-avatar-6',
              resolution: '2k',
              performancePrompt: 'Style B',
            },
          );
          assert.equal(third.status, 200);
          assert.equal(third.json.generatedClips[0].cached, false);
          assert.notEqual(third.json.generatedClips[0].assetId, second.json.generatedClips[0].assetId);
          const submit3 = ctx.mock.requests.find((r) => r.method === 'POST' && r.path === '/v3/models/avatars');
          assert.ok(submit3, 'Changing performancePrompt must invalidate cache and submit a new HeyGen job');
        });
      },
    },
    {
      id: 'T1-F4-5',
      tier: 1,
      feature: 'F4',
      title: 'Caption edit (PUT /drafts/:rev) reuses HeyGen avatar clip',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          const gen = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(gen.status, 200);
          const clipAssetId = gen.json.timeline.clips[0].assetId;
          ctx.mock.requests.length = 0;

          const edited = structuredClone(gen.json.timeline);
          edited.captions[0].text = '字幕修改后不应重跑 HeyGen 生成';
          const putRes = await harness.request(
            'PUT',
            `/api/video-projects/${projectId}/drafts/${gen.json.draft.revision}`,
            { timeline: edited },
          );
          assert.equal(putRes.status, 200);
          assert.equal(putRes.json.draft.revision, gen.json.draft.revision + 1);
          assert.equal(putRes.json.timeline.clips[0].assetId, clipAssetId);
          assert.equal(ctx.mock.requests.length, 0);
        });
      },
    },
    {
      id: 'T1-F4-6',
      tier: 1,
      feature: 'F4',
      title: 'Signed video_url downloaded immediately before expiry',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          pollsBeforeComplete: 1,
          singleUseCdn: true,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          const gen = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(gen.status, 200, `Expected immediate download before single-use CDN expiry: ${gen.raw}`);
          const localUrl = gen.json.assetUrls[gen.json.generatedClips[0].assetId]?.url;
          assert.ok(localUrl, 'Expected local workbench asset download URL');
          const cdnCallsBefore = ctx.mock.requests.filter((r) => r.path.startsWith('/mock-cdn/video/')).length;
          assert.equal(cdnCallsBefore, 1);

          const dlResp = await fetch(localUrl);
          assert.equal(dlResp.status, 200);
          const buf = await dlResp.arrayBuffer();
          assert.ok(buf.byteLength > 1000);
          const cdnCallsAfter = ctx.mock.requests.filter((r) => r.path.startsWith('/mock-cdn/video/')).length;
          assert.equal(cdnCallsAfter, 1);
        });
      },
    },

    // =========================================================================
    // TIER 1 — F5 (5)
    // =========================================================================
    {
      id: 'T1-F5-1',
      tier: 1,
      feature: 'F5',
      title: 'Explicit channel: local-ffmpeg succeeds when HeyGen is unconfigured',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'local-ffmpeg' },
          );
          assert.equal(res.status, 200, res.raw);
          assert.equal(res.json.generatedClips[0].provider, 'local-ffmpeg-avatar');
          assert.equal(ctx.mock.requests.length, 0);
          const assetsRes = await harness.request('GET', `/api/video-projects/${projectId}/assets`);
          const asset = assetsRes.json.assets.find((a) => a.id === res.json.generatedClips[0].assetId);
          const probe = await ffprobeMedia(harness.resolveStorageFile(asset.storageKey));
          const v = probe.streams.find((s) => s.codec_type === 'video');
          assert.equal(v.width, 1080);
          assert.equal(v.height, 1920);
        });
      },
    },
    {
      id: 'T1-F5-2',
      tier: 1,
      feature: 'F5',
      title: 'Explicit channel: local-ffmpeg ignores broken HeyGen config',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: '401' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { apiKey: 'hg_bad_key', verify: false });
          ctx.mock.requests.length = 0;
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'local-ffmpeg' },
          );
          assert.equal(res.status, 200);
          assert.equal(res.json.generatedClips[0].provider, 'local-ffmpeg-avatar');
          assert.equal(ctx.mock.requests.length, 0);
        });
      },
    },
    {
      id: 'T1-F5-3',
      tier: 1,
      feature: 'F5',
      title: 'channel: auto and omitted channel fall back to local-ffmpeg with no keys',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          const r1 = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            {},
          );
          assert.equal(r1.status, 200);
          assert.equal(r1.json.generatedClips[0].provider, 'local-ffmpeg-avatar');

          const r2 = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'auto' },
          );
          assert.equal(r2.status, 200);
          assert.equal(r2.json.generatedClips[0].provider, 'local-ffmpeg-avatar');
          assert.equal(ctx.mock.requests.length, 0);
        });
      },
    },
    {
      id: 'T1-F5-4',
      tier: 1,
      feature: 'F5',
      title: 'channel: auto with configured healthy HeyGen uses HeyGen direct',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'auto' },
          );
          assert.equal(res.status, 200);
          assert.notEqual(res.json.generatedClips[0].provider, 'local-ffmpeg-avatar');
          assert.ok(ctx.mock.requests.length >= 4);
        });
      },
    },
    {
      id: 'T1-F5-5',
      tier: 1,
      feature: 'F5',
      title: 'Explicit channel: heygen-direct NEVER silently falls back to local-ffmpeg',
      async run(ctx) {
        ctx.mock.reset({ avatarSubmitMode: '500', assetsMode: '500' });
        await withHarness(ctx, {}, async (harness) => {
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: false, duration: '4s' });
          // Case A: unconfigured
          const rUnconf = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.ok(rUnconf.status >= 400, `Expected error on unconfigured heygen-direct, got ${rUnconf.status}`);
          assert.ok(rUnconf.json?.error);

          // Case B: upstream 500
          await saveMockConfig(harness, ctx, { verify: false });
          const r500 = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.ok(r500.status >= 400, `Expected error on upstream 500 heygen-direct, got ${r500.status}`);
          assert.ok(r500.json?.error);

          const assets = await harness.request('GET', `/api/video-projects/${projectId}/assets`);
          assert.equal(
            assets.json.assets.filter((a) => a.kind === 'avatar').length,
            0,
            'No fallback local-ffmpeg avatar asset should exist',
          );
        });
      },
    },

    // =========================================================================
    // TIER 1 — F6 (6)
    // =========================================================================
    {
      id: 'F6-T1-01',
      tier: 1,
      feature: 'F6',
      title: 'Monorepo Typecheck & Production Build Gate',
      async run() {
        const tc = await runCommand('pnpm', ['run', 'typecheck'], REPO_ROOT);
        assert.equal(tc.code, 0, `pnpm run typecheck failed:\n${tc.stdout}\n${tc.stderr}`);
        const bld = await runCommand('pnpm', ['run', 'build'], REPO_ROOT);
        assert.equal(bld.code, 0, `pnpm run build failed:\n${bld.stdout}\n${bld.stderr}`);
        const apiDistEntry = path.join(REPO_ROOT, 'apps/api/dist/index.js');
        assert.ok(
          fs.existsSync(apiDistEntry) && fs.statSync(apiDistEntry).size > 0,
          'apps/api/dist/index.js missing or empty',
        );
        const webDist = path.join(REPO_ROOT, 'apps/web/dist');
        assert.ok(fs.existsSync(path.join(webDist, 'index.html')), 'apps/web/dist/index.html missing');
        const assets = fs.readdirSync(path.join(webDist, 'assets'));
        assert.ok(assets.some((f) => f.endsWith('.js')), 'Built JS bundle missing in apps/web/dist/assets');
        assert.ok(assets.some((f) => f.endsWith('.css')), 'Built CSS bundle missing in apps/web/dist/assets');
      },
    },
    {
      id: 'F6-T1-02',
      tier: 1,
      feature: 'F6',
      title: 'Built @dh/api Static & SPA Serving',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const rootRes = await harness.request('GET', '/');
          assert.equal(rootRes.status, 200);
          assert.ok(rootRes.headers.get('content-type')?.includes('text/html'));
          assert.ok(rootRes.raw.includes('id="root"'));

          const spaRes = await harness.request('GET', '/unknown-spa-route');
          assert.equal(spaRes.status, 200);
          assert.ok(spaRes.headers.get('content-type')?.includes('text/html'));
          assert.ok(spaRes.raw.includes('id="root"'));

          const assetMatch = /\/assets\/([^"']+\.js)/.exec(rootRes.raw);
          assert.ok(assetMatch, 'Expected JS asset script tag in index.html');
          const jsRes = await harness.request('GET', `/assets/${assetMatch[1]}`);
          assert.equal(jsRes.status, 200);

          const stRes = await harness.request('GET', '/api/heygen/status');
          assert.equal(stRes.status, 200);
          assert.ok(stRes.headers.get('content-type')?.includes('application/json'));
        });
      },
    },
    {
      id: 'F6-T1-03',
      tier: 1,
      feature: 'F6',
      title: 'Headless Chrome Initial Render Zero-Error Check',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            await cdp.waitForSelector('.glass-header');
            const bodyText = await cdp.evalJson('document.body.innerText');
            assert.ok(bodyText.includes('DH') || bodyText.includes('数字人工作台'));
            cdp.assertZeroUncaughtErrors();
          });
        });
      },
    },
    {
      id: 'F6-T1-04',
      tier: 1,
      feature: 'F6',
      title: 'Glacier-Cyan Glassmorphism Tokens & Computed Styles',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            await cdp.click(SELECTORS.drawerTrigger);
            await cdp.waitForSelector(SELECTORS.drawerPanel);
            const audit = await cdp.auditGlacierCyanTheme({ checkDrawer: true });
            assert.equal(audit.tokens.bg, '#040812');
            assert.equal(audit.tokens.bodyBg, 'rgb(4, 8, 18)');
            assert.equal(audit.tokens.accent, '#0ea5e9');
            assert.equal(audit.tokens.accentCyan, '#06b6d4');
            assert.equal(audit.tokens.accentTeal, '#14b8a6');
            assert.ok(audit.tokens.headerBlur.includes('blur('));
            assert.ok(audit.tokens.cardBlur.includes('blur('));
            assert.ok(audit.tokens.drawerBlur.includes('blur('));
          });
        });
      },
    },
    {
      id: 'F6-T1-05',
      tier: 1,
      feature: 'F6',
      title: 'Header Pill, Drawer Controls & Step 3 Channel UI Render',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            assert.ok(await cdp.exists(SELECTORS.headerPill), 'Header HeyGen status pill missing');
            await cdp.click(SELECTORS.drawerTrigger);
            await cdp.waitForSelector(SELECTORS.drawerPanel);

            const link = await cdp.getElementInfo(SELECTORS.onboardingLink);
            assert.ok(link?.attrs?.href?.includes('app.heygen.com/developers/api'), 'Onboarding link href mismatch');
            assert.ok(await cdp.exists(SELECTORS.apiKeyInput), 'API Key input missing');
            assert.ok(await cdp.exists(SELECTORS.usageSpecCard), 'Usage spec card missing');
            await cdp.click(SELECTORS.drawerClose);

            const chan = await cdp.getElementInfo(SELECTORS.step3ChannelSelect);
            assert.ok(chan?.options, 'Step 3 channel selector missing');
            const vals = chan.options.map((o) => o.value);
            for (const reqOpt of ['auto', 'heygen-direct', 'fal-heygen', 'local-ffmpeg']) {
              assert.ok(vals.includes(reqOpt), `Missing channel option ${reqOpt}`);
            }
            assert.ok(await cdp.exists(SELECTORS.step3GenerateAvatarBtn));
            cdp.assertZeroUncaughtErrors();
          });
        });
      },
    },
    {
      id: 'F6-T1-06',
      tier: 1,
      feature: 'F6',
      title: 'Responsive Viewport Layout Integrity (1440x900 & 720x900)',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            for (const [w, h] of [[1440, 900], [720, 900]]) {
              await cdp.setViewport(w, h);
              await cdp.click(SELECTORS.drawerTrigger);
              await cdp.waitForSelector(SELECTORS.drawerPanel);
              const metrics = await cdp.evalJson(`(() => {
                const drawer = document.querySelector('[data-testid="heygen-drawer"], .agent-drawer');
                return {
                  scrollW: document.documentElement.scrollWidth,
                  innerW: window.innerWidth,
                  drawerW: drawer ? drawer.getBoundingClientRect().width : 0,
                };
              })()`);
              assert.ok(metrics.scrollW <= metrics.innerW, `Horizontal overflow at ${w}x${h}: ${metrics.scrollW} > ${metrics.innerW}`);
              assert.ok(metrics.drawerW > 0 && metrics.drawerW <= metrics.innerW * 0.98, `Drawer clipped at ${w}x${h}`);
              await cdp.click(SELECTORS.drawerClose);
            }
          });
        });
      },
    },

    // =========================================================================
    // TIER 2 — F1 (5)
    // =========================================================================
    {
      id: 'T2-F1-1',
      tier: 2,
      feature: 'F1',
      title: 'Missing API key on initial save (400)',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const res = await harness.request('PUT', '/api/heygen/config', { baseUrl: ctx.mock.baseUrl });
          assert.equal(res.status, 400);
          assert.ok(res.json?.error);
          const st = await harness.request('GET', '/api/heygen/status');
          assert.equal(st.json.status, 'unconfigured');
        });
      },
    },
    {
      id: 'T2-F1-2',
      tier: 2,
      feature: 'F1',
      title: 'Invalid baseUrl protocol rejected (400, zero network calls)',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          for (const badUrl of ['ftp://bad-host', 'javascript:alert(1)']) {
            const res = await harness.request('PUT', '/api/heygen/config', {
              apiKey: 'hg_test_123456',
              baseUrl: badUrl,
            });
            assert.equal(res.status, 400, `Expected 400 for baseUrl=${badUrl}`);
            assert.ok(res.json?.error);
          }
          assert.equal(ctx.mock.requests.length, 0);
        });
      },
    },
    {
      id: 'T2-F1-3',
      tier: 2,
      feature: 'F1',
      title: 'Invalid defaultModel or defaultResolution rejected (400)',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const res = await harness.request('PUT', '/api/heygen/config', {
            apiKey: 'hg_test_123456',
            defaultModel: 'bad-model',
            defaultResolution: '8k',
          });
          assert.equal(res.status, 400);
          assert.ok(res.json?.error);
        });
      },
    },
    {
      id: 'T2-F1-4',
      tier: 2,
      feature: 'F1',
      title: 'Env fallback (HEYGEN_API_KEY) & DB override precedence',
      async run(ctx) {
        const envKey = 'hg_env_boot_1111';
        const dbKey = 'hg_db_key_2222';
        ctx.mock.reset({ validKeys: [envKey, dbKey], usersMeMode: 'wallet', walletBalance: 12.5 });
        await withHarness(ctx, { HEYGEN_API_KEY: envKey }, async (harness) => {
          const s1 = await harness.request('GET', '/api/heygen/status');
          assert.equal(s1.status, 200);
          assert.equal(s1.json.config.source, 'env');
          ctx.mock.assertAllAuthenticatedWith(envKey);

          ctx.mock.requests.length = 0;
          await saveMockConfig(harness, ctx, { apiKey: dbKey, verify: false });
          const s2 = await harness.request('GET', '/api/heygen/status');
          assert.equal(s2.json.config.source, 'database');
          ctx.mock.assertAllAuthenticatedWith(dbKey);

          ctx.mock.requests.length = 0;
          await harness.request('DELETE', '/api/heygen/config');
          const s3 = await harness.request('GET', '/api/heygen/status');
          assert.equal(s3.json.config.source, 'env');
          ctx.mock.assertAllAuthenticatedWith(envKey);
        });
      },
    },
    {
      id: 'T2-F1-5',
      tier: 2,
      feature: 'F1',
      title: 'Save with verify: true when key is invalid (401)',
      async run(ctx) {
        const badKey = 'hg_bad_key_0000';
        ctx.mock.reset({ usersMeMode: '401' });
        await withHarness(ctx, {}, async (harness) => {
          const res = await harness.request('PUT', '/api/heygen/config', {
            apiKey: badKey,
            baseUrl: ctx.mock.baseUrl,
            verify: true,
          });
          assert.equal(res.status, 200);
          assert.equal(res.json.verified, false);
          assert.equal(res.json.status.status, 'invalid_or_expired');
          assert.equal(res.json.status.loggedIn, false);
          assert.equal(res.json.status.readyToGenerate, false);
          assert.ok(!res.raw.includes(badKey));
          harness.assertSecretNotInLogs(badKey);
        });
      },
    },

    // =========================================================================
    // TIER 2 — F2 (6)
    // =========================================================================
    {
      id: 'T2-F2-1',
      tier: 2,
      feature: 'F2',
      title: 'Wallet balance exactly $0.00 (insufficient_balance)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 0, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'insufficient_balance');
          assert.equal(res.json.loggedIn, true);
          assert.equal(res.json.readyToGenerate, false);
          assert.equal(res.json.account.walletBalanceUsd, 0);
        });
      },
    },
    {
      id: 'T2-F2-2',
      tier: 2,
      feature: 'F2',
      title: 'Subscription Free plan with 0 credits (insufficient_balance)',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'subscription',
          subscriptionPlan: 'free',
          premiumCreditsRemaining: 0,
          addOnCreditsRemaining: 0,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'insufficient_balance');
          assert.equal(res.json.loggedIn, true);
          assert.equal(res.json.readyToGenerate, false);
          assert.equal(res.json.account.subscriptionPlan, 'free');
        });
      },
    },
    {
      id: 'T2-F2-3',
      tier: 2,
      feature: 'F2',
      title: 'Expired key via past expires_at even when /users/me returns 200',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 10.0,
          expiresAt: '2020-01-01T00:00:00Z',
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'invalid_or_expired');
          assert.equal(res.json.loggedIn, false);
          assert.equal(res.json.readyToGenerate, false);
        });
      },
    },
    {
      id: 'T2-F2-4',
      tier: 2,
      feature: 'F2',
      title: 'Forbidden (403) on /v3/users/me',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: '403', errorRequestId: 'req_403' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.equal(res.json.status, 'forbidden');
          assert.equal(res.json.loggedIn, false);
          assert.equal(res.json.readyToGenerate, false);
          assert.ok(res.json.errorCode);
        });
      },
    },
    {
      id: 'T2-F2-5',
      tier: 2,
      feature: 'F2',
      title: 'Rate-limited (429) with Retry-After & upstream timeout',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: '429', retryAfterSec: 3 });
        await withHarness(ctx, { HEYGEN_TIMEOUT_MS: '600' }, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const r429 = await harness.request('GET', '/api/heygen/status');
          assert.equal(r429.status, 200);
          assert.equal(r429.json.status, 'query_failed');
          assert.equal(r429.json.readyToGenerate, false);
          assert.ok(r429.json.message.length > 0);

          ctx.mock.updateScenario({ usersMeMode: 'timeout', timeoutDelayMs: 2500 });
          const rTimeout = await harness.request('GET', '/api/heygen/status');
          assert.equal(rTimeout.status, 200);
          assert.equal(rTimeout.json.status, 'query_failed');
          assert.equal(rTimeout.json.readyToGenerate, false);
        });
      },
    },
    {
      id: 'T2-F2-6',
      tier: 2,
      feature: 'F2',
      title: 'Partial failure when /v3/api_keys/self fails (500) while /v3/users/me succeeds',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 10.0, apiKeysSelfMode: '500' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/status');
          assert.equal(res.status, 200);
          assert.ok(['authenticated', 'query_failed'].includes(res.json.status));
          assert.ok(res.json.message.length > 0);
        });
      },
    },

    // =========================================================================
    // TIER 2 — F3 (5)
    // =========================================================================
    {
      id: 'T2-F3-1',
      tier: 2,
      feature: 'F3',
      title: 'Clip duration below minimum (durationSec=1 < 2s)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 10.0, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/preflight?durationSec=1');
          assert.equal(res.status, 200);
          assert.equal(res.json.ready, false);
          assert.ok(res.json.blockers.length >= 1);
        });
      },
    },
    {
      id: 'T2-F3-2',
      tier: 2,
      feature: 'F3',
      title: 'Clip duration above maximum (durationSec=65 > 60s)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 20.0, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const res = await harness.request('GET', '/api/heygen/preflight?durationSec=65');
          assert.equal(res.status, 200);
          assert.equal(res.json.ready, false);
          assert.ok(res.json.blockers.length >= 1);
        });
      },
    },
    {
      id: 'T2-F3-3',
      tier: 2,
      feature: 'F3',
      title: 'Exact boundary durations (durationSec=2 and durationSec=60)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 20.0, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const r2 = await harness.request(
            'GET',
            '/api/heygen/preflight?durationSec=2&model=heygen-avatar-6-turbo&resolution=1080p',
          );
          assert.equal(r2.status, 200);
          assert.equal(r2.json.ready, true);
          assert.equal(r2.json.blockers.length, 0);
          assert.equal(r2.json.estimatedCredits, 20);

          const r60 = await harness.request(
            'GET',
            '/api/heygen/preflight?durationSec=60&model=heygen-avatar-6-turbo&resolution=1080p',
          );
          assert.equal(r60.status, 200);
          assert.equal(r60.json.ready, true);
          assert.equal(r60.json.blockers.length, 0);
          assert.equal(r60.json.estimatedCredits, 600);
          assert.ok(Math.abs(r60.json.estimatedUsd - 3.0) < 1e-6);
        });
      },
    },
    {
      id: 'T2-F3-4',
      tier: 2,
      feature: 'F3',
      title: 'Free subscription watermark warning & subscription credits check',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'subscription',
          subscriptionPlan: 'free',
          premiumCreditsRemaining: 100,
          addOnCreditsRemaining: 0,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const rOk = await harness.request('GET', '/api/heygen/preflight?durationSec=5');
          assert.equal(rOk.status, 200);
          assert.ok(rOk.json.warnings.length >= 1, 'Expected free-plan watermark/wallet warning');

          ctx.mock.updateScenario({ premiumCreditsRemaining: 20, addOnCreditsRemaining: 0 });
          const rLow = await harness.request('GET', '/api/heygen/preflight?durationSec=5');
          assert.equal(rLow.status, 200);
          assert.equal(rLow.json.ready, false);
          assert.ok(rLow.json.blockers.length >= 1);
        });
      },
    },
    {
      id: 'T2-F3-5',
      tier: 2,
      feature: 'F3',
      title: 'Invalid or omitted preflight query params handled cleanly',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 10.0, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, {
            defaultModel: 'heygen-avatar-6',
            defaultResolution: '2k',
            verify: false,
          });
          const rDefault = await harness.request('GET', '/api/heygen/preflight');
          assert.equal(rDefault.status, 200);
          assert.equal(rDefault.json.model, 'heygen-avatar-6');
          assert.equal(rDefault.json.resolution, '2k');

          const rBad = await harness.request('GET', '/api/heygen/preflight?durationSec=abc');
          assert.ok(rBad.status === 200 || rBad.status === 400);
          if (rBad.status === 200) {
            assert.ok(Number.isFinite(rBad.json.estimatedCredits));
          }

          const rNeg = await harness.request('GET', '/api/heygen/preflight?durationSec=-5');
          assert.ok(
            rNeg.status === 400 || (rNeg.status === 200 && rNeg.json.ready === false),
            `Expected 400 or ready=false for durationSec=-5, got status=${rNeg.status} ready=${rNeg.json?.ready}`,
          );
        });
      },
    },

    // =========================================================================
    // TIER 2 — F4 (6)
    // =========================================================================
    {
      id: 'T2-F4-1',
      tier: 2,
      feature: 'F4',
      title: 'HeyGen 402 insufficient_credit on submit (no local fallback)',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 10.0, avatarSubmitMode: '402' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.ok(res.status >= 400);
          assert.ok(res.json?.error);
          const assets = await harness.request('GET', `/api/video-projects/${projectId}/assets`);
          assert.equal(assets.json.assets.filter((a) => a.kind === 'avatar' && a.status === 'ready').length, 0);
        });
      },
    },
    {
      id: 'T2-F4-2',
      tier: 2,
      feature: 'F4',
      title: 'Transient 429 with Retry-After recovers on retry',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          avatarSubmitFailFirstN: 1,
          avatarSubmitFailStatus: 429,
          avatarSubmitRetryAfter: '0',
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(res.status, 200, res.raw);
          const submits = ctx.mock.requests.filter((r) => r.method === 'POST' && r.path === '/v3/models/avatars');
          assert.equal(submits.length, 2);
        });
      },
    },
    {
      id: 'T2-F4-3',
      tier: 2,
      feature: 'F4',
      title: 'Video job polling returns status: failed',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          pollsBeforeComplete: 1,
          videoTerminalStatus: 'failed',
          videoFailureCode: 'render_failed',
          videoFailureMessage: 'Mock avatar render error',
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.ok(res.status >= 400);
          assert.ok(res.raw.includes('render_failed') || res.raw.includes('Mock avatar render error'));
        });
      },
    },
    {
      id: 'T2-F4-4',
      tier: 2,
      feature: 'F4',
      title: 'Polling timeout (HEYGEN_TIMEOUT_MS exceeded) without duplicate submits',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          videoTerminalStatus: 'hang',
        });
        await withHarness(ctx, { HEYGEN_TIMEOUT_MS: '450', HEYGEN_POLL_INTERVAL_MS: '25' }, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const t0 = Date.now();
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          const elapsed = Date.now() - t0;
          assert.ok(res.status >= 400);
          assert.ok(elapsed < 4000, `Timeout took too long: ${elapsed}ms`);
          const submits = ctx.mock.requests.filter((r) => r.method === 'POST' && r.path === '/v3/models/avatars');
          assert.ok(submits.length <= 1, `Expected <= 1 submit on timeout, got ${submits.length}`);
        });
      },
    },
    {
      id: 'T2-F4-5',
      tier: 2,
      feature: 'F4',
      title: 'Short-clip variance (~3.93s accepted) vs severe shortfall (1s rejected)',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 20.0,
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar393s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const d1 = await harness.createDraftForProject({ duration: '4s' });
          const okRes = await harness.request(
            'POST',
            `/api/video-projects/${d1.projectId}/drafts/${d1.draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(okRes.status, 200, `Expected shortfall<=3 to pass: ${okRes.raw}`);

          ctx.mock.updateScenario({ cdnFixturePath: ctx.fixtures.mockAvatar1s });
          const d2 = await harness.createDraftForProject({ duration: '4s' });
          const badRes = await harness.request(
            'POST',
            `/api/video-projects/${d2.projectId}/drafts/${d2.draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(badRes.status, 400, `Expected severe shortfall=90 to return 400, got ${badRes.status}`);
        });
      },
    },
    {
      id: 'T2-F4-6',
      tier: 2,
      feature: 'F4',
      title: 'Read-only key (403) or unconfigured key on explicit heygen-direct fails explicitly',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 10.0, scopeMode: 'read_only' });
        await withHarness(ctx, {}, async (harness) => {
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const unconf = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.ok(unconf.status >= 400 && unconf.status < 500);

          await saveMockConfig(harness, ctx, { verify: false });
          const ro = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.ok(ro.status >= 400 && ro.status < 500);
          const assets = await harness.request('GET', `/api/video-projects/${projectId}/assets`);
          assert.equal(assets.json.assets.filter((a) => a.kind === 'avatar').length, 0);
        });
      },
    },

    // =========================================================================
    // TIER 2 — F5 (5)
    // =========================================================================
    {
      id: 'T2-F5-1',
      tier: 2,
      feature: 'F5',
      title: 'Explicit channel: fal-heygen fails explicitly when FAL_KEY is unset',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, { FAL_KEY: '' }, async (harness) => {
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'fal-heygen' },
          );
          assert.ok(res.status >= 400, `Expected explicit error for fal-heygen without FAL_KEY, got ${res.status}`);
          assert.ok(res.json?.error);
          assert.equal(ctx.mock.requests.length, 0);
        });
      },
    },
    {
      id: 'T2-F5-2',
      tier: 2,
      feature: 'F5',
      title: 'channel: auto falls back to local-ffmpeg when HeyGen fails',
      async run(ctx) {
        ctx.mock.reset({ assetsMode: '500', avatarSubmitMode: '500' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'auto' },
          );
          assert.equal(res.status, 200, res.raw);
          assert.equal(res.json.generatedClips[0].provider, 'local-ffmpeg-avatar');
        });
      },
    },
    {
      id: 'T2-F5-3',
      tier: 2,
      feature: 'F5',
      title: 'Switching channels (local-ffmpeg -> heygen-direct) avoids cache collision',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const localRes = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'local-ffmpeg' },
          );
          assert.equal(localRes.status, 200);
          assert.equal(localRes.json.generatedClips[0].provider, 'local-ffmpeg-avatar');

          const hgRes = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(hgRes.status, 200);
          assert.notEqual(hgRes.json.generatedClips[0].provider, 'local-ffmpeg-avatar');
          assert.notEqual(hgRes.json.generatedClips[0].assetId, localRes.json.generatedClips[0].assetId);
        });
      },
    },
    {
      id: 'T2-F5-4',
      tier: 2,
      feature: 'F5',
      title: 'Invalid channel value rejected cleanly (400)',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const res = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'unknown-provider' },
          );
          assert.equal(res.status, 400);
          assert.ok(res.json?.error);
        });
      },
    },
    {
      id: 'T2-F5-5',
      tier: 2,
      feature: 'F5',
      title: 'Full local-ffmpeg Step 1-4 regression + render idempotency dedup',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const { projectId, draft } = await harness.createDraftForProject({ withBroll: true, duration: '12s' });
          const avt = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'local-ffmpeg' },
          );
          assert.equal(avt.status, 200);
          assert.equal(avt.json.generatedClips[0].provider, 'local-ffmpeg-avatar');

          const edited = structuredClone(avt.json.timeline);
          edited.captions[0].text = '回归测试字幕更新';
          const putRes = await harness.request(
            'PUT',
            `/api/video-projects/${projectId}/drafts/${avt.json.draft.revision}`,
            { timeline: edited },
          );
          assert.equal(putRes.status, 200);

          const idemKey = `e2e-idem-${Date.now()}`;
          const r1 = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/renders`,
            { draftRevision: putRes.json.draft.revision },
            { 'Idempotency-Key': idemKey },
          );
          assert.equal(r1.status, 202);

          const r2 = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/renders`,
            { draftRevision: putRes.json.draft.revision },
            { 'Idempotency-Key': idemKey },
          );
          assert.equal(r2.status, 202);
          assert.equal(r2.json.jobId, r1.json.jobId);
          assert.equal(r2.json.deduplicated, true);

          const projGet = await harness.request('GET', `/api/video-projects/${projectId}/drafts`);
          assert.equal(projGet.status, 200, projGet.raw);
          const frozenDraft = projGet.json.drafts.find((d) => d.revision === putRes.json.draft.revision);
          assert.ok(frozenDraft, 'Expected frozen draft revision in /drafts response');
          assert.equal(frozenDraft.status, 'frozen');
        });
      },
    },

    // =========================================================================
    // TIER 2 — F6 (6)
    // =========================================================================
    {
      id: 'F6-T2-01',
      tier: 2,
      feature: 'F6',
      title: 'Zero Violet RGB Hue Leakage Audit',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            await cdp.click(SELECTORS.drawerTrigger);
            await cdp.waitForSelector(SELECTORS.drawerPanel);
            const audit = await cdp.auditGlacierCyanTheme({ checkDrawer: true });
            assert.equal(
              audit.violetViolations.length,
              0,
              `Violet RGB hues detected outside excluded prism selectors: ${JSON.stringify(audit.violetViolations)}`,
            );
          });
        });
      },
    },
    {
      id: 'F6-T2-02',
      tier: 2,
      feature: 'F6',
      title: 'Invalid Key (401) UI Error Banner Without Uncaught Exceptions',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: '401' });
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            await uiFillAndSaveConfig(cdp, ctx.mock.baseUrl, 'hg_bad_ui_key_401');
            await cdp.waitForSelector(SELECTORS.drawerErrorBanner);
            const banner = await cdp.getElementInfo(SELECTORS.drawerErrorBanner);
            assert.ok(banner?.visible && banner.text.length > 0);
            const badge = await cdp.getElementInfo(SELECTORS.statusBadge);
            assert.ok(
              badge?.attrs?.['data-status'] === 'invalid_or_expired' ||
                (badge?.text || '').includes('失效') ||
                (badge?.text || '').includes('invalid'),
            );
            cdp.assertZeroUncaughtErrors();
          });
        });
      },
    },
    {
      id: 'F6-T2-03',
      tier: 2,
      feature: 'F6',
      title: 'Upstream 500 / query_failed UI Resilience',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: '500' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            await cdp.click(SELECTORS.drawerTrigger);
            await cdp.waitForSelector(SELECTORS.drawerPanel);
            await cdp.click(SELECTORS.verifyBtn);
            await cdp.waitForSelector(SELECTORS.drawerErrorBanner);
            await cdp.click(SELECTORS.drawerClose);
            if (await cdp.exists(SELECTORS.step3PreflightRefresh)) {
              await cdp.click(SELECTORS.step3PreflightRefresh);
            }
            const rootChildren = await cdp.evalJson('document.getElementById("root").children.length');
            assert.ok(rootChildren > 0);
            cdp.assertZeroUncaughtErrors({ allowHttp5xx: false });
          });
        });
      },
    },
    {
      id: 'F6-T2-04',
      tier: 2,
      feature: 'F6',
      title: 'Secret Masking & Zero Raw API Key Exposure in DOM & Storage',
      async run(ctx) {
        const secret = 'hg_live_secret_987654321';
        ctx.mock.reset({ validKeys: [secret], usersMeMode: 'wallet', walletBalance: 12.5 });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { apiKey: secret, verify: false });
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            await cdp.click(SELECTORS.drawerTrigger);
            await cdp.waitForSelector(SELECTORS.drawerPanel);
            const domDump = await cdp.evalJson(`(() => ({
              bodyText: document.body.innerText,
              inputs: Array.from(document.querySelectorAll('input')).map(i => i.value),
              ls: JSON.stringify(localStorage),
              ss: JSON.stringify(sessionStorage),
            }))()`);
            assert.ok(!domDump.bodyText.includes(secret));
            assert.ok(!domDump.inputs.some((v) => v.includes(secret)));
            assert.ok(!domDump.ls.includes(secret));
            assert.ok(!domDump.ss.includes(secret));
            const maskedInfo = await cdp.getElementInfo(SELECTORS.maskedKey);
            assert.ok(maskedInfo?.text?.includes('*') || maskedInfo?.text?.includes('•'));
          });
        });
      },
    },
    {
      id: 'F6-T2-05',
      tier: 2,
      feature: 'F6',
      title: 'Modal Backdrop Dismiss & Propagation Isolation',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            await cdp.click(SELECTORS.drawerTrigger);
            await cdp.waitForSelector(SELECTORS.drawerPanel);

            const bdInfo = await cdp.getElementInfo(SELECTORS.drawerBackdrop);
            assert.equal(bdInfo?.attrs?.role, 'dialog');
            assert.equal(bdInfo?.attrs?.['aria-modal'], 'true');

            await cdp.click(SELECTORS.drawerPanel);
            assert.ok(await cdp.exists(SELECTORS.drawerPanel), 'Clicking inside drawer must keep it open');

            await cdp.clickBackdropOutside(SELECTORS.drawerBackdrop, SELECTORS.drawerPanel);
            await new Promise((r) => setTimeout(r, 150));
            assert.equal(await cdp.exists(SELECTORS.drawerPanel), false, 'Backdrop click must close drawer');
          });
        });
      },
    },
    {
      id: 'F6-T2-06',
      tier: 2,
      feature: 'F6',
      title: 'Step 3 Explicit Channel Failure Banner Without UI Crash',
      async run(ctx) {
        ctx.mock.reset();
        await withHarness(ctx, {}, async (harness) => {
          const recording = await harness.uploadAsset('proj_default', 'audio', ctx.fixtures.recording4s, 'audio/wav');
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            await cdp.click(SELECTORS.demoAssetsBtn);
            await cdp.waitForText('body', '已入库 4 个素材');
            await cdp.click(SELECTORS.recordingTab);
            await cdp.selectValue(SELECTORS.recordingSelect, recording.id);
            await cdp.click(SELECTORS.alignRecordingBtn);
            await cdp.waitForSelector('audio');
            await cdp.click(SELECTORS.generateDraftBtn);
            await cdp.waitForText('body', 'Revision #1');

            await cdp.selectValue(SELECTORS.step3ChannelSelect, 'heygen-direct');
            await cdp.click(SELECTORS.step3GenerateAvatarBtn);
            await cdp.waitForSelector(SELECTORS.globalErrorBanner);
            const errInfo = await cdp.getElementInfo(SELECTORS.globalErrorBanner);
            assert.ok(errInfo?.visible && errInfo.text.length > 0);
            const genBtn = await cdp.getElementInfo(SELECTORS.step3GenerateAvatarBtn);
            assert.equal(genBtn.disabled, false, 'Generate button should be re-enabled after failure');
            cdp.assertZeroUncaughtErrors({ allowHttp5xx: false });
          });
        });
      },
    },
  ];
}
