import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdpClient } from './e2e/cdp-client.mjs';
import { createMockHeyGenServer } from './e2e/mock-heygen-v3.mjs';
import {
  TestRuntimeHarness,
  assertProdDbUntouched,
  captureProdDbSnapshot,
  ffprobeMedia,
  generateDeterministicFixtures,
} from './e2e/runtime-harness.mjs';
import { getTier1And2Tests } from './e2e/tiers-1-2.mjs';
import { getTier3And4Tests } from './e2e/tiers-3-4.mjs';

function parseArgs(argv) {
  const opts = {
    tier: 'all',
    list: false,
    only: null,
    selfTest: false,
    json: false,
    preferTsx: false,
  };
  for (const arg of argv) {
    if (arg === '--list') opts.list = true;
    else if (arg === '--self-test') opts.selfTest = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--tsx') opts.preferTsx = true;
    else if (arg.startsWith('--tier=')) opts.tier = arg.slice('--tier='.length);
    else if (arg.startsWith('--only=')) opts.only = arg.slice('--only='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/e2e-heygen.mjs [--tier=1|2|3|4|all] [--list] [--only=<id>] [--self-test] [--tsx] [--json]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

function getAllTests() {
  return [...getTier1And2Tests(), ...getTier3And4Tests()];
}

function validateSuiteCatalog(tests) {
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const seen = new Set();
  for (const t of tests) {
    assert.ok(!seen.has(t.id), `Duplicate test ID: ${t.id}`);
    seen.add(t.id);
    counts[t.tier] = (counts[t.tier] || 0) + 1;
  }
  assert.ok(counts[1] >= 30, `Tier 1 must have >= 30 tests, found ${counts[1]}`);
  assert.ok(counts[2] >= 30, `Tier 2 must have >= 30 tests, found ${counts[2]}`);
  assert.ok(counts[3] >= 6, `Tier 3 must have >= 6 tests, found ${counts[3]}`);
  assert.ok(counts[4] >= 5, `Tier 4 must have >= 5 tests, found ${counts[4]}`);
  return counts;
}

async function runSelfTest(preferTsx) {
  const beforeDb = captureProdDbSnapshot();
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-e2e-selftest-fixtures-'));
  let mock = null;
  let harness = null;
  let cdp = null;

  try {
    console.log('[self-test] 1/5 Generating deterministic FFmpeg fixtures...');
    const fixtures = await generateDeterministicFixtures(fixtureRoot);
    for (const [k, p] of Object.entries(fixtures)) {
      assert.ok(fs.existsSync(p) && fs.statSync(p).size > 0, `Fixture missing/empty: ${k}`);
    }
    const probe10 = await ffprobeMedia(fixtures.mockAvatar10s);
    const probe393 = await ffprobeMedia(fixtures.mockAvatar393s);
    assert.equal(Number(probe393.streams[0].nb_frames), 118);
    assert.ok(Number(probe10.format.duration) >= 9.9);

    console.log('[self-test] 2/5 Verifying Mock HeyGen v3 HTTP + CDN server...');
    mock = await createMockHeyGenServer(fixtures.mockAvatar10s);
    mock.reset({ validKeys: ['hg_selftest_key'], usersMeMode: 'wallet', walletBalance: 12.5 });

    const meResp = await fetch(`${mock.baseUrl}/v3/users/me`, {
      headers: { 'X-Api-Key': 'hg_selftest_key' },
    });
    assert.equal(meResp.status, 200);
    assert.ok(meResp.headers.get('x-heygen-request-id'));
    const meJson = await meResp.json();
    assert.equal(meJson.data.remaining_balance, 12.5);

    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(fixtures.portrait)], { type: 'image/png' }), 'portrait.png');
    const upResp = await fetch(`${mock.baseUrl}/v3/assets`, {
      method: 'POST',
      headers: { 'X-Api-Key': 'hg_selftest_key' },
      body: form,
    });
    assert.equal(upResp.status, 200);
    const upJson = await upResp.json();
    const imgAssetId = upJson.data.asset_id;

    const audioForm = new FormData();
    audioForm.append('file', new Blob([fs.readFileSync(fixtures.recording4s)], { type: 'audio/wav' }), 'rec.wav');
    const upAudio = await fetch(`${mock.baseUrl}/v3/assets`, {
      method: 'POST',
      headers: { 'X-Api-Key': 'hg_selftest_key' },
      body: audioForm,
    });
    const audioAssetId = (await upAudio.json()).data.asset_id;

    const subResp = await fetch(`${mock.baseUrl}/v3/models/avatars`, {
      method: 'POST',
      headers: { 'X-Api-Key': 'hg_selftest_key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'heygen-avatar-6-turbo',
        resolution: '1080p',
        reference_images: [{ type: 'asset_id', asset_id: imgAssetId }],
        audio: { type: 'asset_id', asset_id: audioAssetId },
      }),
    });
    assert.equal(subResp.status, 202);
    const vid = (await subResp.json()).data.video_id;

    const poll1 = await (await fetch(`${mock.baseUrl}/v3/videos/${vid}`, { headers: { 'X-Api-Key': 'hg_selftest_key' } })).json();
    assert.equal(poll1.data.status, 'pending');
    const poll2 = await (await fetch(`${mock.baseUrl}/v3/videos/${vid}`, { headers: { 'X-Api-Key': 'hg_selftest_key' } })).json();
    assert.equal(poll2.data.status, 'completed');
    const cdnResp = await fetch(poll2.data.video_url);
    assert.equal(cdnResp.status, 200);
    assert.ok((await cdnResp.arrayBuffer()).byteLength > 1000);
    mock.assertNoLegacyPaths();
    mock.assertAllAuthenticatedWith('hg_selftest_key');
    mock.assertUploadBeforeGenerate();

    console.log('[self-test] 3/5 Spawning isolated @dh/api & checking /health...');
    harness = new TestRuntimeHarness({
      mockBaseUrl: mock.baseUrl,
      fixtures,
      preferTsx,
    });
    const health = await harness.startApi();
    assert.equal(health.ok, true);

    console.log('[self-test] 4/5 Verifying baseline local-ffmpeg avatar pipeline...');
    const { projectId, draft } = await harness.createDraftForProject({ duration: '4s' });
    const avtRes = await harness.request(
      'POST',
      `/api/video-projects/${projectId}/drafts/${draft.revision}/avatar-clips`,
      {},
    );
    assert.equal(avtRes.status, 200, avtRes.raw);
    assert.equal(avtRes.json.generatedClips[0].provider, 'local-ffmpeg-avatar');

    console.log('[self-test] 5/5 Verifying headless Chrome CDP + glacier-cyan tokens...');
    cdp = new CdpClient();
    await cdp.launch();
    await cdp.navigate(`${harness.apiBase}/`);
    await cdp.waitForSelector('.glass-header');
    const audit = await cdp.auditGlacierCyanTheme();
    assert.equal(audit.tokens.bg, '#040812');
    assert.equal(audit.tokens.bodyBg, 'rgb(4, 8, 18)');
    assert.equal(audit.violetViolations.length, 0);
    cdp.assertZeroUncaughtErrors();

    assertProdDbUntouched(beforeDb);
    console.log('[self-test] PASS! Mock HeyGen v3, FFmpeg fixtures, isolated @dh/api, local-ffmpeg baseline, CDP, and zero-DB-mutation all verified.');
  } finally {
    if (cdp) await cdp.close();
    if (harness) await harness.cleanup();
    if (mock) await mock.close();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allTests = getAllTests();
  const counts = validateSuiteCatalog(allTests);

  if (opts.list) {
    for (const t of allTests) {
      console.log(`[Tier ${t.tier}] [${t.feature}] ${t.id} — ${t.title}`);
    }
    console.log(
      `\nTotal: ${allTests.length} tests (Tier 1: ${counts[1]}, Tier 2: ${counts[2]}, Tier 3: ${counts[3]}, Tier 4: ${counts[4]})`,
    );
    return;
  }

  if (opts.selfTest) {
    await runSelfTest(opts.preferTsx);
    return;
  }

  let selected = allTests;
  if (opts.only) {
    selected = allTests.filter((t) => t.id === opts.only);
    if (selected.length === 0) {
      throw new Error(`No test found with id=${opts.only}`);
    }
  } else if (opts.tier !== 'all') {
    const tierNum = Number(opts.tier);
    if (![1, 2, 3, 4].includes(tierNum)) {
      throw new Error(`Invalid --tier=${opts.tier}; expected 1|2|3|4|all`);
    }
    selected = allTests.filter((t) => t.tier === tierNum);
  }

  const beforeDb = captureProdDbSnapshot();
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-e2e-fixtures-'));
  const fixtures = await generateDeterministicFixtures(fixtureRoot);
  const mock = await createMockHeyGenServer(fixtures.mockAvatar10s);
  const ctx = { mock, fixtures, preferTsx: opts.preferTsx };

  const results = [];
  let passed = 0;
  let failed = 0;

  try {
    for (const t of selected) {
      const t0 = Date.now();
      try {
        await t.run(ctx);
        const ms = Date.now() - t0;
        passed += 1;
        results.push({ id: t.id, tier: t.tier, feature: t.feature, status: 'PASS', ms });
        console.log(`PASS [T${t.tier}] ${t.id} (${ms}ms) — ${t.title}`);
      } catch (err) {
        const ms = Date.now() - t0;
        failed += 1;
        const message = err instanceof Error ? err.stack || err.message : String(err);
        results.push({ id: t.id, tier: t.tier, feature: t.feature, status: 'FAIL', ms, error: message });
        console.error(`FAIL [T${t.tier}] ${t.id} (${ms}ms) — ${t.title}\n${message}`);
      }
    }

    assertProdDbUntouched(beforeDb);
  } finally {
    await mock.close();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed, ${selected.length} total.`);
  if (opts.json) {
    console.log(JSON.stringify({ passed, failed, total: selected.length, results }, null, 2));
  }
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[e2e-heygen] Fatal error:', err);
  process.exit(1);
});
