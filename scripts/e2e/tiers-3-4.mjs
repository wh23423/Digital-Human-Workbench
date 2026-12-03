import assert from 'node:assert/strict';
import { CdpClient, SELECTORS } from './cdp-client.mjs';
import { TestRuntimeHarness, ffprobeMedia } from './runtime-harness.mjs';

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

async function uiPrepareDraftOnDefaultProject(cdp, harness, ctx) {
  const recording = await harness.uploadAsset('proj_default', 'audio', ctx.fixtures.recording4s, 'audio/wav');
  await cdp.navigate(`${harness.apiBase}/`);
  await cdp.click(SELECTORS.demoAssetsBtn);
  await cdp.waitForText('body', '已入库 4');
  await cdp.click(SELECTORS.recordingTab);
  await cdp.selectValue(SELECTORS.recordingSelect, recording.id);
  await cdp.click(SELECTORS.alignRecordingBtn);
  await cdp.waitForSelector('audio');
  await cdp.click(SELECTORS.generateDraftBtn);
  await cdp.waitForText('body', 'Revision #1');
  return recording;
}

export function getTier3And4Tests() {
  return [
    // =========================================================================
    // TIER 3 — Pairwise Combinations (7)
    // =========================================================================
    {
      id: 'T3-01',
      tier: 3,
      feature: 'F1×F2×F3×F4',
      title: 'Config Save -> Status -> Preflight -> Generate -> Cache Hit',
      async run(ctx) {
        const key = 'hg_pairwise_t301_1234';
        ctx.mock.reset({
          validKeys: [key],
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          scopeMode: 'full',
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          const cfg = await saveMockConfig(harness, ctx, { apiKey: key });
          assert.equal(cfg.status.status, 'authenticated');

          const st = await harness.request('GET', '/api/heygen/status');
          assert.equal(st.json.status, 'authenticated');
          assert.equal(st.json.account.billingType, 'wallet');
          assert.equal(st.json.account.walletBalanceUsd, 12.5);

          const pre = await harness.request(
            'GET',
            '/api/heygen/preflight?durationSec=4&model=heygen-avatar-6-turbo&resolution=1080p',
          );
          assert.equal(pre.json.ready, true);
          assert.equal(pre.json.estimatedCredits, 40);
          assert.ok(Math.abs(pre.json.estimatedUsd - 0.2) < 1e-6);

          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const gen1 = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(gen1.status, 200);
          assert.equal(gen1.json.generatedClips[0].cached, false);
          assert.equal(
            ctx.mock.requests.filter((r) => r.method === 'POST' && r.path === '/v3/models/avatars').length,
            1,
          );

          const gen2 = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(gen2.status, 200);
          assert.equal(gen2.json.generatedClips[0].cached, true);
          assert.equal(
            ctx.mock.requests.filter((r) => r.method === 'POST' && r.path === '/v3/models/avatars').length,
            1,
          );
          ctx.mock.assertAllAuthenticatedWith(key);
        });
      },
    },
    {
      id: 'T3-02',
      tier: 3,
      feature: 'F1×F4×F5',
      title: 'Dynamic Channel Switching (heygen-direct -> local-ffmpeg -> auto)',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const dA = await harness.createDraftForProject({ duration: '4s', projectName: 'Project A' });
          const resA = await harness.request(
            'POST',
            `/api/video-projects/${dA.projectId}/drafts/${dA.draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(resA.status, 200);
          assert.notEqual(resA.json.generatedClips[0].provider, 'local-ffmpeg-avatar');

          const dB = await harness.createDraftForProject({ duration: '4s', projectName: 'Project B' });
          const resB = await harness.request(
            'POST',
            `/api/video-projects/${dB.projectId}/drafts/${dB.draft.revision}/avatar-clips`,
            { channel: 'local-ffmpeg' },
          );
          assert.equal(resB.status, 200);
          assert.equal(resB.json.generatedClips[0].provider, 'local-ffmpeg-avatar');

          ctx.mock.updateScenario({ assetsMode: '500', avatarSubmitMode: '500' });
          const dC = await harness.createDraftForProject({ duration: '4s', projectName: 'Project C' });
          const resC = await harness.request(
            'POST',
            `/api/video-projects/${dC.projectId}/drafts/${dC.draft.revision}/avatar-clips`,
            { channel: 'auto' },
          );
          assert.equal(resC.status, 200);
          assert.equal(resC.json.generatedClips[0].provider, 'local-ffmpeg-avatar');
        });
      },
    },
    {
      id: 'T3-03',
      tier: 3,
      feature: 'F1×F2×F3×F5',
      title: 'Clear Config -> Unconfigured -> Preflight Blocker -> Explicit Channel Error',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 12.5 });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: true });
          const del = await harness.request('DELETE', '/api/heygen/config');
          assert.equal(del.status, 200);

          const st = await harness.request('GET', '/api/heygen/status');
          assert.equal(st.json.status, 'unconfigured');
          assert.equal(st.json.loggedIn, false);

          const pre = await harness.request('GET', '/api/heygen/preflight?durationSec=4');
          assert.equal(pre.json.ready, false);
          assert.ok(pre.json.blockers.length >= 1);

          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const gen = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.ok(gen.status >= 400);
          assert.ok(gen.json?.error);
          const assets = await harness.request('GET', `/api/video-projects/${projectId}/assets`);
          assert.equal(assets.json.assets.filter((a) => a.kind === 'avatar').length, 0);
        });
      },
    },
    {
      id: 'T3-04',
      tier: 3,
      feature: 'F1×F2×F3×F4×F6',
      title: 'Full Headless Chrome UI Pairwise Pipeline',
      async run(ctx) {
        const key = 'hg_ui_pipeline_5678';
        ctx.mock.reset({
          validKeys: [key],
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          scopeMode: 'full',
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            const recording = await uiPrepareDraftOnDefaultProject(cdp, harness, ctx);

            await cdp.click(SELECTORS.drawerTrigger);
            await cdp.waitForSelector(SELECTORS.drawerPanel);
            await cdp.fillInput(SELECTORS.apiKeyInput, key);
            if (await cdp.exists(SELECTORS.baseUrlInput)) {
              await cdp.fillInput(SELECTORS.baseUrlInput, ctx.mock.baseUrl);
            }
            await cdp.click(SELECTORS.saveVerifyBtn);
            await cdp.waitForText(SELECTORS.balanceDisplay, '12.5');
            await cdp.click(SELECTORS.drawerClose);

            await cdp.waitForText(SELECTORS.headerPill, '12.5');
            await cdp.selectValue(SELECTORS.step3ChannelSelect, 'heygen-direct');
            if (await cdp.exists(SELECTORS.step3PreflightRefresh)) {
              await cdp.click(SELECTORS.step3PreflightRefresh);
            }
            await cdp.waitForSelector(SELECTORS.step3Preflight);
            const preText = (await cdp.getElementInfo(SELECTORS.step3Preflight)).text;
            assert.ok(preText.includes('40') || preText.includes('0.2'));

            assert.ok(recording.id);
            await cdp.click(SELECTORS.step3GenerateAvatarBtn);
            await cdp.waitForText('body', '片段#0:');
            await cdp.waitForText('body', 'Revision #2');
            cdp.assertZeroUncaughtErrors();
          });
        });
      },
    },
    {
      id: 'T3-05',
      tier: 3,
      feature: 'F2×F3×F4',
      title: 'Billing Type x Model x Resolution Matrix',
      async run(ctx) {
        ctx.mock.reset({
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const billingModes = [
            { usersMeMode: 'wallet', walletBalance: 50.0 },
            { usersMeMode: 'subscription', subscriptionPlan: 'creator', premiumCreditsRemaining: 500, addOnCreditsRemaining: 50 },
            { usersMeMode: 'usage_based', usageSpendingUsd: 1.5, usageCapUsd: 100 },
          ];
          const models = [
            { model: 'heygen-avatar-6-turbo', resolution: '1080p', crPerSec: 10, usdPerSec: 0.05 },
            { model: 'heygen-avatar-6-turbo', resolution: '2k', crPerSec: 18, usdPerSec: 0.09 },
            { model: 'heygen-avatar-6', resolution: '1080p', crPerSec: 20, usdPerSec: 0.1 },
            { model: 'heygen-avatar-6', resolution: '2k', crPerSec: 29, usdPerSec: 0.145 },
          ];

          for (const bm of billingModes) {
            ctx.mock.updateScenario(bm);
            for (const m of models) {
              const pre = await harness.request(
                'GET',
                `/api/heygen/preflight?durationSec=3.2&model=${m.model}&resolution=${m.resolution}`,
              );
              assert.equal(pre.status, 200);
              assert.equal(pre.json.ready, true);
              assert.equal(pre.json.estimatedDurationSec, 4);
              assert.equal(pre.json.estimatedCredits, 4 * m.crPerSec);
              assert.ok(Math.abs(pre.json.estimatedUsd - 4 * m.usdPerSec) < 1e-6);
            }
          }

          ctx.mock.updateScenario(billingModes[1]);
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const gen = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct', model: 'heygen-avatar-6', resolution: '2k' },
          );
          assert.equal(gen.status, 200);
          const submit = ctx.mock.requests.find((r) => r.method === 'POST' && r.path === '/v3/models/avatars');
          assert.equal(submit.bodyJson.model, 'heygen-avatar-6');
          assert.equal(submit.bodyJson.resolution, '2k');
        });
      },
    },
    {
      id: 'T3-06',
      tier: 3,
      feature: 'F2×F3×F4×F5',
      title: 'Read-Only Key Scope Enforcement',
      async run(ctx) {
        ctx.mock.reset({ usersMeMode: 'wallet', walletBalance: 25.0, scopeMode: 'read_only' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });
          const st = await harness.request('GET', '/api/heygen/status');
          assert.equal(st.json.status, 'authenticated_read_only');
          assert.equal(st.json.readyToGenerate, false);

          const pre = await harness.request('GET', '/api/heygen/preflight?durationSec=4');
          assert.equal(pre.json.ready, false);
          assert.ok(pre.json.blockers.length >= 1);

          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const gen = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.ok(gen.status >= 400 && gen.status < 500);
          const assets = await harness.request('GET', `/api/video-projects/${projectId}/assets`);
          assert.equal(assets.json.assets.filter((a) => a.kind === 'avatar').length, 0);
        });
      },
    },
    {
      id: 'T3-07',
      tier: 3,
      feature: 'F1×F4',
      title: 'Cross-Restart SQLite Persistence & Cache Continuity',
      async run(ctx) {
        const key = 'hg_restart_cache_9999';
        ctx.mock.reset({
          validKeys: [key],
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { apiKey: key });
          const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
          const gen1 = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(gen1.status, 200);
          assert.equal(gen1.json.generatedClips[0].cached, false);

          await harness.restartApi({ HEYGEN_API_KEY: '' });
          ctx.mock.requests.length = 0;

          const st = await harness.request('GET', '/api/heygen/status');
          assert.equal(st.json.status, 'authenticated');
          assert.equal(st.json.config.source, 'database');
          assert.ok(!st.raw.includes(key));

          const gen2 = await harness.request(
            'POST',
            `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(gen2.status, 200);
          assert.equal(gen2.json.generatedClips[0].cached, true);
          assert.equal(gen2.json.generatedClips[0].assetId, gen1.json.generatedClips[0].assetId);
          assert.equal(
            ctx.mock.requests.filter((r) => r.method === 'POST' && r.path === '/v3/models/avatars').length,
            0,
          );
        });
      },
    },

    // =========================================================================
    // TIER 4 — Real-World End-to-End Application Scenarios (5)
    // =========================================================================
    {
      id: 'T4-01',
      tier: 4,
      feature: 'R1-R4',
      title: 'Onboarding to First HeyGen Digital Human Video (Full UI + Media)',
      async run(ctx) {
        const key = 'hg_onboard_live_4321';
        ctx.mock.reset({
          validKeys: [key],
          usersMeMode: 'wallet',
          walletBalance: 12.5,
          scopeMode: 'full',
          pollsBeforeComplete: 2,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            await uiPrepareDraftOnDefaultProject(cdp, harness, ctx);

            const pillInit = await cdp.getElementInfo(SELECTORS.headerPill);
            assert.ok(pillInit?.text.includes('未配置') || pillInit?.attrs?.['data-heygen-status'] === 'unconfigured');

            await cdp.click(SELECTORS.drawerTrigger);
            await cdp.waitForSelector(SELECTORS.drawerPanel);
            const onboarding = await cdp.getElementInfo(SELECTORS.onboardingLink);
            assert.ok(onboarding?.attrs?.href?.includes('app.heygen.com/developers/api'));
            const specCard = await cdp.getElementInfo(SELECTORS.usageSpecCard);
            assert.ok(specCard?.text.includes('v3') && specCard?.text.includes('X-Api-Key'));

            await cdp.fillInput(SELECTORS.apiKeyInput, key);
            if (await cdp.exists(SELECTORS.baseUrlInput)) {
              await cdp.fillInput(SELECTORS.baseUrlInput, ctx.mock.baseUrl);
            }
            await cdp.click(SELECTORS.saveVerifyBtn);
            await cdp.waitForText(SELECTORS.balanceDisplay, '12.5');
            await cdp.click(SELECTORS.drawerClose);

            await cdp.selectValue(SELECTORS.step3ChannelSelect, 'heygen-direct');
            if (await cdp.exists(SELECTORS.step3PreflightRefresh)) {
              await cdp.click(SELECTORS.step3PreflightRefresh);
            }
            await cdp.waitForSelector(SELECTORS.step3Preflight);
            await cdp.click(SELECTORS.step3GenerateAvatarBtn);
            await cdp.waitForText('body', 'Revision #2');
            await cdp.waitForText('body', '片段#0:');

            await cdp.click(SELECTORS.saveDraftEditsBtn);
            await cdp.waitForText('body', 'Revision #3');
            cdp.assertZeroUncaughtErrors();
          });

          const assetsRes = await harness.request('GET', '/api/video-projects/proj_default/assets');
          const avatarAssets = assetsRes.json.assets.filter((a) => a.kind === 'avatar');
          assert.equal(avatarAssets.length, 1);
          const probe = await ffprobeMedia(harness.resolveStorageFile(avatarAssets[0].storageKey));
          assert.ok(probe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'));
        });
      },
    },
    {
      id: 'T4-02',
      tier: 4,
      feature: 'R2-R3',
      title: 'Empty Wallet Fallback to local-ffmpeg',
      async run(ctx) {
        const key = 'hg_empty_wallet_0001';
        ctx.mock.reset({ validKeys: [key], usersMeMode: 'wallet', walletBalance: 0, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { apiKey: key, verify: false });
          await withCdp(async (cdp) => {
            await uiPrepareDraftOnDefaultProject(cdp, harness, ctx);
            await cdp.waitForSelector(SELECTORS.step3Preflight);
            const preText = (await cdp.getElementInfo(SELECTORS.step3Preflight)).text;
            assert.ok(preText.length > 0);

            await cdp.selectValue(SELECTORS.step3ChannelSelect, 'heygen-direct');
            await cdp.click(SELECTORS.step3GenerateAvatarBtn);
            await cdp.waitForSelector(SELECTORS.globalErrorBanner);

            await cdp.selectValue(SELECTORS.step3ChannelSelect, 'local-ffmpeg');
            await cdp.click(SELECTORS.step3GenerateAvatarBtn);
            await cdp.waitForText('body', 'local-ffmpeg-avatar');
            await cdp.waitForText('body', 'Revision #2');
            cdp.assertZeroUncaughtErrors({ allowHttp5xx: false });
          });

          const assetsRes = await harness.request('GET', '/api/video-projects/proj_default/assets');
          const avt = assetsRes.json.assets.find((a) => a.kind === 'avatar');
          assert.ok(avt);
          const probe = await ffprobeMedia(harness.resolveStorageFile(avt.storageKey));
          assert.ok(probe.streams.some((s) => s.codec_type === 'video'));
        });
      },
    },
    {
      id: 'T4-03',
      tier: 4,
      feature: 'R1-R3',
      title: 'Key Rotation After 401 Expiry & Mid-Session Recovery',
      async run(ctx) {
        const oldKey = 'hg_revoked_old_1111';
        const newKey = 'hg_rotated_new_2222';
        ctx.mock.reset({
          validKeys: [newKey],
          usersMeMode: 'wallet',
          walletBalance: 15.0,
          scopeMode: 'full',
          pollsBeforeComplete: 1,
          cdnFixturePath: ctx.fixtures.mockAvatar10s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { apiKey: oldKey, verify: false });
          await withCdp(async (cdp) => {
            await uiPrepareDraftOnDefaultProject(cdp, harness, ctx);
            await cdp.selectValue(SELECTORS.step3ChannelSelect, 'heygen-direct');
            await cdp.click(SELECTORS.step3GenerateAvatarBtn);
            await cdp.waitForSelector(SELECTORS.globalErrorBanner);

            // Rotate key in drawer without reloading page (preserving draft in UI state)
            await cdp.click(SELECTORS.drawerTrigger);
            await cdp.waitForSelector(SELECTORS.drawerPanel);
            await cdp.fillInput(SELECTORS.apiKeyInput, newKey);
            ctx.mock.requests.length = 0;
            await cdp.click(SELECTORS.saveVerifyBtn);
            await cdp.waitForText(SELECTORS.balanceDisplay, '15');
            await cdp.click(SELECTORS.drawerClose);

            await cdp.click(SELECTORS.step3GenerateAvatarBtn);
            await cdp.waitForText('body', 'Revision #2');
            await cdp.waitForText('body', '片段#0:');
            cdp.assertZeroUncaughtErrors();
          });
          ctx.mock.assertAllAuthenticatedWith(newKey);
        });
      },
    },
    {
      id: 'T4-04',
      tier: 4,
      feature: 'R3',
      title: 'Multi-Clip Draft Cost Estimation, Short-Clip Variance & Signed URL Persistence',
      async run(ctx) {
        ctx.mock.reset({
          usersMeMode: 'wallet',
          walletBalance: 25.0,
          scopeMode: 'full',
          pollsBeforeComplete: 1,
          singleUseCdn: true,
          cdnFixturePath: ctx.fixtures.mockAvatar393s,
        });
        await withHarness(ctx, {}, async (harness) => {
          await saveMockConfig(harness, ctx, { verify: false });

          // First verify 4.0s clip with 3.93s (~118 frames) short variance passes
          const dShort = await harness.createDraftForProject({ duration: '4s', projectName: 'ShortVar' });
          const genShort = await harness.request(
            'POST',
            `/api/video-projects/${dShort.projectId}/drafts/${dShort.draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(genShort.status, 200);

          // Multi-clip 12s + B-roll with single-use CDN expiry
          ctx.mock.requests.length = 0;
          const dMulti = await harness.createDraftForProject({
            withBroll: true,
            duration: '12s',
            projectName: 'MultiClip',
          });
          const avatarClips = dMulti.timeline.clips.filter((c) => c.kind === 'avatar');
          assert.equal(avatarClips.length, 2);
          const totalSec = Math.ceil(
            avatarClips.reduce((acc, c) => acc + (c.endFrame - c.startFrame) / dMulti.timeline.canvas.fps, 0),
          );
          const pre = await harness.request(
            'GET',
            `/api/heygen/preflight?durationSec=${totalSec}&model=heygen-avatar-6-turbo&resolution=1080p`,
          );
          assert.equal(pre.json.ready, true);
          assert.equal(pre.json.estimatedCredits, totalSec * 10);

          const genMulti1 = await harness.request(
            'POST',
            `/api/video-projects/${dMulti.projectId}/drafts/${dMulti.draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(genMulti1.status, 200);
          assert.equal(genMulti1.json.generatedClips.length, 2);
          assert.equal(
            ctx.mock.requests.filter((r) => r.method === 'POST' && r.path === '/v3/models/avatars').length,
            2,
          );

          // Repeat call must hit cache with 0 paid submissions
          ctx.mock.requests.length = 0;
          const genMulti2 = await harness.request(
            'POST',
            `/api/video-projects/${dMulti.projectId}/drafts/${dMulti.draft.revision}/avatar-clips`,
            { channel: 'heygen-direct' },
          );
          assert.equal(genMulti2.status, 200);
          assert.ok(genMulti2.json.generatedClips.every((c) => c.cached === true));
          assert.equal(ctx.mock.requests.length, 0);
        });
      },
    },
    {
      id: 'T4-05',
      tier: 4,
      feature: 'R4',
      title: 'Full Visual, Glacier-Cyan Theme & Zero-Error Production Readiness Audit',
      async run(ctx) {
        const secret = 'hg_visual_audit_secret_7777';
        ctx.mock.reset({ validKeys: [secret], usersMeMode: 'wallet', walletBalance: 12.5, scopeMode: 'full' });
        await withHarness(ctx, {}, async (harness) => {
          await withCdp(async (cdp) => {
            await cdp.navigate(`${harness.apiBase}/`);
            const states = [
              async () => {
                // unconfigured
                await cdp.click(SELECTORS.drawerTrigger);
                await cdp.waitForSelector(SELECTORS.drawerPanel);
              },
              async () => {
                // authenticated wallet
                await cdp.fillInput(SELECTORS.apiKeyInput, secret);
                if (await cdp.exists(SELECTORS.baseUrlInput)) {
                  await cdp.fillInput(SELECTORS.baseUrlInput, ctx.mock.baseUrl);
                }
                await cdp.click(SELECTORS.saveVerifyBtn);
                await cdp.waitForText(SELECTORS.balanceDisplay, '12.5');
              },
              async () => {
                // authenticated subscription
                ctx.mock.updateScenario({
                  usersMeMode: 'subscription',
                  subscriptionPlan: 'creator',
                  premiumCreditsRemaining: 240,
                });
                await cdp.click(SELECTORS.verifyBtn);
                await cdp.waitForText(SELECTORS.balanceDisplay, '240');
              },
              async () => {
                // authenticated_read_only
                ctx.mock.updateScenario({ usersMeMode: 'wallet', walletBalance: 10.0, scopeMode: 'read_only' });
                await cdp.click(SELECTORS.verifyBtn);
                await cdp.waitForSelector([
                  '[data-testid="heygen-status-badge"][data-status="authenticated_read_only"]',
                  '[data-testid="heygen-drawer"]:has-text("只读")',
                  '[data-testid="heygen-drawer"]:has-text("read_only")',
                ]);
                await cdp.waitForText(SELECTORS.balanceDisplay, '10');
                await cdp.waitForSelector([
                  '[data-testid="heygen-verify-btn"]:not([disabled])',
                  'button:has-text("仅校验"):not([disabled])',
                ]);
              },
              async () => {
                // invalid_or_expired
                ctx.mock.updateScenario({ usersMeMode: '401' });
                await cdp.click(SELECTORS.verifyBtn);
                await cdp.waitForSelector([
                  '[data-testid="heygen-status-badge"][data-status="invalid_or_expired"]',
                  '[data-testid="heygen-drawer"]:has-text("invalid")',
                  '[data-testid="heygen-drawer"]:has-text("凭证无效")',
                ]);
                await cdp.waitForSelector(SELECTORS.drawerErrorBanner);
                await cdp.waitForSelector([
                  '[data-testid="heygen-verify-btn"]:not([disabled])',
                  'button:has-text("仅校验"):not([disabled])',
                ]);
              },
              async () => {
                // query_failed
                ctx.mock.updateScenario({ usersMeMode: '500' });
                await cdp.click(SELECTORS.verifyBtn);
                await cdp.waitForSelector([
                  '[data-testid="heygen-status-badge"][data-status="query_failed"]',
                  '[data-testid="heygen-drawer"]:has-text("状态查询失败")',
                  '[data-testid="heygen-drawer"]:has-text("query_failed")',
                ]);
                await cdp.waitForSelector(SELECTORS.drawerErrorBanner);
                await cdp.waitForSelector([
                  '[data-testid="heygen-verify-btn"]:not([disabled])',
                  'button:has-text("仅校验"):not([disabled])',
                ]);
              },
            ];

            for (const step of states) {
              await step();
              for (const [w, h] of [[1440, 900], [720, 900]]) {
                await cdp.setViewport(w, h);
                const audit = await cdp.auditGlacierCyanTheme({ checkDrawer: true });
                assert.equal(audit.tokens.bg, '#040812');
                assert.equal(audit.tokens.bodyBg, 'rgb(4, 8, 18)');
                assert.ok(audit.tokens.headerBlur.includes('blur('));
                assert.ok(audit.tokens.drawerBlur.includes('blur('));
                assert.equal(
                  audit.violetViolations.length,
                  0,
                  `Violet leak at ${w}x${h}: ${JSON.stringify(audit.violetViolations)}`,
                );
                const overflow = await cdp.evalJson(
                  'document.documentElement.scrollWidth > window.innerWidth',
                );
                assert.equal(overflow, false, `Horizontal overflow at ${w}x${h}`);
              }
            }

            const rawSecretLeaked = await cdp.evalJson(
              `document.body.innerText.includes(${JSON.stringify(secret)})`,
            );
            assert.equal(rawSecretLeaked, false, 'Raw secret leaked into DOM text');
            await cdp.click(SELECTORS.drawerClose);
            cdp.assertZeroUncaughtErrors({ allowHttp5xx: false });
          });
        });
      },
    },
  ];
}
