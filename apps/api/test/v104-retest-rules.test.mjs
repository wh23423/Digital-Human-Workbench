import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assetKindMatchesMedia,
  canRetryFailedAsset,
  describeAvatarOutcome,
  heygenClipDurationSec,
  heygenDurationBlocker,
  generationBlockedByPreflight,
  isGenerateShortcut,
  isSaveShortcut,
  kindMismatchMessage,
  mapClipProgressToOverall,
  paidGenerationConfirmText,
  paidGenerationNeedsConfirm,
  tickProgressWithinStage,
  userFacingProviderMessage,
} from '../../../packages/shared/dist/studio-rules.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('V-102: auto channel with a configured HeyGen key is blocked by preflight blockers', () => {
  assert.equal(
    generationBlockedByPreflight({
      channel: 'auto',
      blockers: ['单段口播音频时长须在 2–60 秒之间（当前 1.50s）。'],
      heygenConfigured: true,
    }),
    true,
  );
  assert.equal(
    generationBlockedByPreflight({
      channel: 'heygen-direct',
      blockers: ['尚未配置 HeyGen API Key，无法使用直连通道生成视频。'],
      heygenConfigured: false,
    }),
    true,
  );
  assert.equal(
    generationBlockedByPreflight({
      channel: 'auto',
      blockers: ['尚未配置 HeyGen API Key，无法使用直连通道生成视频。'],
      heygenConfigured: false,
    }),
    false,
  );
  assert.equal(
    generationBlockedByPreflight({
      channel: 'local-ffmpeg',
      blockers: ['单段口播音频时长须在 2–60 秒之间（当前 1.50s）。'],
      heygenConfigured: true,
    }),
    false,
  );
});

test('V-106: paid shortcuts require a cost confirmation and stay behind the preflight gate', () => {
  assert.equal(isGenerateShortcut({ key: 'Enter', ctrlKey: true, metaKey: false }), true);
  assert.equal(isGenerateShortcut({ key: 'Enter', ctrlKey: false, metaKey: false }), false);
  assert.equal(
    paidGenerationNeedsConfirm({ channel: 'auto', heygenConfigured: true }),
    true,
  );
  assert.equal(
    paidGenerationNeedsConfirm({ channel: 'local-ffmpeg', heygenConfigured: true }),
    false,
  );
  const text = paidGenerationConfirmText({
    channel: 'auto',
    estimatedCredits: 6,
    estimatedUsd: 1.2,
  });
  assert.match(text, /6 积分/);
  assert.match(text, /\$1\.20/);
  assert.match(text, /确认后才会提交/);
  assert.equal(
    generationBlockedByPreflight({
      channel: 'auto',
      blockers: ['当前剩余积分不足'],
      heygenConfigured: true,
    }) && paidGenerationNeedsConfirm({ channel: 'auto', heygenConfigured: true }),
    true,
  );
});

test('V-105: shortcut helpers match Ctrl/Cmd keys and App wires generate shortcut safely', () => {
  assert.equal(isSaveShortcut({ key: 's', ctrlKey: true, metaKey: false }), true);
  assert.equal(isSaveShortcut({ key: 'S', ctrlKey: false, metaKey: true }), true);
  assert.equal(isSaveShortcut({ key: 's', ctrlKey: false, metaKey: false }), false);
  const app = fs.readFileSync(path.join(repoRoot, 'apps/web/src/App.tsx'), 'utf8');
  assert.match(app, /isGenerateShortcut\(event\) && !typing/);
});

test('V-102: a padded 2.0s timeline still uses the stored 1.5s audio', () => {
  const sec = heygenClipDurationSec({
    startFrame: 0,
    endFrame: 60,
    fps: 30,
    narrationDurationMs: 1500,
  });
  assert.equal(sec, 1.5);
  assert.match(heygenDurationBlocker(sec) || '', /1\.50/);
  assert.equal(
    heygenDurationBlocker(
      heygenClipDurationSec({
        startFrame: 0,
        endFrame: 90,
        fps: 30,
        narrationDurationMs: 10000,
      }),
    ),
    null,
  );
});

test('V-103: a degraded avatar result is a warning, not a green success', () => {
  const warning = describeAvatarOutcome({
    fallback: true,
    fallbackReason: '账户余额或积分不足，已改用本机静帧视频',
    channelUsed: 'local-ffmpeg',
    clipsGenerated: 1,
  });
  assert.equal(warning.tone, 'warning');
  assert.match(warning.title, /静帧/);
  assert.match(warning.detail, /余额|积分/);
  assert.doesNotMatch(`${warning.title}${warning.detail}`, /生成完成/);
  const ok = describeAvatarOutcome({
    degraded: false,
    channelUsed: 'heygen-direct',
    clipsGenerated: 1,
  });
  assert.equal(ok.tone, 'success');
});

test('V-104: single-clip progress moves through stages instead of jumping from 10 to 100', () => {
  const uploading = mapClipProgressToOverall(0, 1, 22);
  const submitting = mapClipProgressToOverall(0, 1, 48);
  const polling = mapClipProgressToOverall(0, 1, 70);
  assert.ok(uploading < submitting);
  assert.ok(submitting < polling);
  assert.ok(polling < 100);
  let current = submitting;
  current = tickProgressWithinStage(current, submitting + 6);
  assert.equal(current, submitting + 1);
  assert.equal(tickProgressWithinStage(submitting + 6, submitting + 6), submitting + 6);
});

test('V-101: failed-asset retry rule and streamlined voice+avatar workbench UI', () => {
  assert.equal(canRetryFailedAsset('failed'), true);
  assert.equal(canRetryFailedAsset('ready'), false);
  const app = fs.readFileSync(path.join(repoRoot, 'apps/web/src/App.tsx'), 'utf8');
  const preview = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/VideoPreviewStudio.tsx'),
    'utf8',
  );
  assert.doesNotMatch(app, /准备素材（形象图/);
  assert.doesNotMatch(preview, /最终成片合成导出/);
  assert.match(preview, /data-testid="step4-tab-avatars"/);
  assert.match(preview, /data-testid="step4-tab-voices"/);
  assert.match(preview, /data-testid="step4-open-folder-btn"/);
});

test('V-107 / F-03: kind and detected media family must agree', () => {
  assert.equal(assetKindMatchesMedia('audio', 'image'), false);
  assert.equal(assetKindMatchesMedia('portrait', 'image'), true);
  assert.equal(assetKindMatchesMedia('portrait', 'audio'), false);
  assert.equal(assetKindMatchesMedia('broll', 'video'), true);
  const message = kindMismatchMessage('audio', 'image');
  assert.match(message, /图片/);
  assert.match(message, /人声音频/);
  assert.doesNotMatch(message, /unsupported mimeType/);
});

test('F-24: provider failures shown to users do not keep the English sentence', () => {
  const credit = userFacingProviderMessage({
    status: 402,
    code: 'insufficient_credit',
    message: 'Your account has 5 credits but this video requires 30 credits.',
  });
  assert.match(credit.message, /余额|积分/);
  assert.doesNotMatch(credit.message, /Your account/);
  assert.match(credit.technical || '', /Your account/);

  const limited = userFacingProviderMessage({
    status: 429,
    code: 'rate_limit_exceeded',
    message: 'Too many requests',
  });
  assert.match(limited.message, /频繁/);
  assert.doesNotMatch(limited.message, /Too many/);

  const outage = userFacingProviderMessage({
    status: 500,
    code: 'http_500',
    message: 'Upstream temporary outage',
  });
  assert.match(outage.message, /暂时不可用|稍后/);
  assert.doesNotMatch(outage.message, /Upstream/);

  const audio = userFacingProviderMessage({
    status: 400,
    code: 'audio_processing_error',
    message: 'audio_processing_error',
  });
  assert.match(audio.message, /音频/);
  assert.doesNotMatch(audio.message, /audio_processing_error/);
});

test('F-26: listed leftover copy is gone from the studio UI', () => {
  const app = fs.readFileSync(path.join(repoRoot, 'apps/web/src/App.tsx'), 'utf8');
  const breeze = fs.readFileSync(
    path.join(repoRoot, 'apps/web/src/components/BreezeCloudStudio.tsx'),
    'utf8',
  );
  const ui = `${app}\n${breeze}`;
  assert.doesNotMatch(ui, /已生成完成/);
  assert.doesNotMatch(ui, /voice_description/);
  assert.doesNotMatch(ui, /\(broll\)/);
  assert.doesNotMatch(ui, /类型: /);
  assert.doesNotMatch(ui, /分辨率: /);
  assert.doesNotMatch(ui, /清嗓子/);
  assert.doesNotMatch(ui, /Breeze 云端工作台 \(/);
  const welcomes = ui.match(/欢迎使用[^'"`]{0,80}/g) || [];
  assert.ok(welcomes.length > 0);
  assert.ok(welcomes.every((line) => line.startsWith('欢迎使用数字人工作台')));
});
