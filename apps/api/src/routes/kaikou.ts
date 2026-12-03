import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { db } from '../db.js';
import { FFMPEG_BIN, probeMedia } from '../media.js';
import {
  BreezeCloudApiError,
  cloneAndSaveLocalAudioToBreezeCloud,
  deleteBreezeCloudVoice,
  hasEffectiveBreezeCloudKey,
  renameBreezeCloudVoice,
} from '../providers/breeze-cloud.js';
import { getBreezeStatus } from '../providers/breeze-manager.js';
import { updateAvatarProfile } from '../providers/avatar-profiles.js';
import { generateNarrationAudio } from '../providers/tts.js';
import { createDownloadUrl, resolveStoragePath } from '../storage.js';
import { mapAssetRow } from './workbench.js';

const execFileAsync = promisify(execFile);

export const kaikouRouter: express.Router = express.Router();

function getKaikouDspScript(): string {
  return path.join(config.repoRoot, 'apps/api/scripts/kaikou_dsp.py');
}

async function runKaikouDsp<T>(args: string[]): Promise<T> {
  const script = getKaikouDspScript();
  const { stdout } = await execFileAsync('python', [script, ...args], {
    maxBuffer: 4 * 1024 * 1024,
    timeout: 120_000,
  });
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || '{}';
  return JSON.parse(lastLine) as T;
}

kaikouRouter.get('/status', async (_req, res) => {
  try {
    const [dsp, breeze] = await Promise.all([
      runKaikouDsp<{ ok: boolean; python: string; wpe: boolean }>(['check']).catch(
        () => ({ ok: false, python: '', wpe: false }),
      ),
      getBreezeStatus().catch(() => null),
    ]);
    res.json({
      installed: dsp.ok,
      pythonVersion: dsp.python,
      wpeSupported: dsp.wpe,
      breezeLoaded: Boolean(breeze?.modelLoaded),
      breezeInstalled: Boolean(breeze?.installed),
      breezeCloudConfigured: hasEffectiveBreezeCloudKey(),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

const cleanRefSchema = z.object({
  projectId: z.string().trim().min(1).default('proj_default'),
  assetId: z.string().trim().min(1),
  sceneLabel: z.string().trim().max(40).default('参考音'),
  wpe: z.boolean().optional(),
});

kaikouRouter.post('/clean-ref', async (req, res) => {
  const parsed = cleanRefSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid clean-ref payload' });
    return;
  }

  const { projectId, assetId, sceneLabel, wpe } = parsed.data;
  const row = db
    .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
    .get(assetId, projectId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: `找不到音频素材：${assetId}` });
    return;
  }

  const srcAsset = mapAssetRow(row);
  const srcPath = resolveStoragePath(srcAsset.storageKey);
  if (!fs.existsSync(srcPath)) {
    res.status(404).json({ error: '音频文件在本地磁盘中不存在' });
    return;
  }

  // Convert non-wav (webm/mp3/m4a from browser mic or phone) to temporary WAV before DSP
  const tempDir = path.join(config.tempDir, 'kaikou');
  fs.mkdirSync(tempDir, { recursive: true });
  const wavInput = path.join(tempDir, `in_${crypto.randomUUID().slice(0, 10)}.wav`);

  const newAssetId = `ast_${crypto.randomUUID().slice(0, 12)}`;
  const storageKey = `projects/${projectId}/assets/${newAssetId}.wav`;
  const dstPath = resolveStoragePath(storageKey);
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });

  try {
    await execFileAsync(FFMPEG_BIN, [
      '-y',
      '-i',
      srcPath,
      '-acodec',
      'pcm_s16le',
      '-ar',
      '48000',
      '-ac',
      '1',
      wavInput,
    ]);

    const dspArgs = ['clean', '--input', wavInput, '--output', dstPath, '--lufs', '-23'];
    if (wpe) dspArgs.push('--wpe');

    const report = await runKaikouDsp<{
      ok: boolean;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
      denoised: boolean;
      wpeApplied: boolean;
      qualityPass: boolean;
      warnings: string[];
    }>(dspArgs);

    const probe = await probeMedia(dstPath);
    const now = new Date().toISOString();
    const cleanName = `kaikou精修_${sceneLabel}_${newAssetId.slice(-4)}.wav`;

    db.prepare(
      `INSERT INTO assets (
        id, project_id, kind, name, mime_type, storage_key, sha256,
        size_bytes, duration_ms, status, created_at
      ) VALUES (?, ?, 'audio', ?, 'audio/wav', ?, ?, ?, ?, 'ready', ?)`,
    ).run(
      newAssetId,
      projectId,
      cleanName,
      storageKey,
      probe.sha256,
      probe.sizeBytes,
      probe.durationMs ?? 5000,
      now,
    );

    const saved = mapAssetRow(
      db.prepare('SELECT * FROM assets WHERE id = ?').get(newAssetId) as Record<string, unknown>,
    );

    res.json({
      asset: {
        ...saved,
        previewUrl: createDownloadUrl(saved.storageKey, 3600),
      },
      report,
    });
  } catch (err) {
    if (fs.existsSync(dstPath)) {
      try {
        fs.rmSync(dstPath, { force: true });
      } catch {
        // ignore
      }
    }
    res.status(500).json({
      error: `kaikou 音质精修失败：${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    if (fs.existsSync(wavInput)) {
      try {
        fs.rmSync(wavInput, { force: true });
      } catch {
        // ignore
      }
    }
  }
});

const DEFAULT_AUDITION_LINES = [
  { text: '最近很多朋友问我，做一条 1080P 的数字人视频到底难不难？', pauseSec: 0.4 },
  { text: '其实拆开看，真没那么玄乎。', pauseSec: 0.35 },
  { text: '只要把脚本写成人话，声音别带播音腔，', pauseSec: 0.25 },
  { text: '再用 Python 把渲染流程串起来，十分钟就能跑完一条成片，效果还挺自然的。', pauseSec: 0.3 },
];

const auditionSchema = z.object({
  projectId: z.string().trim().min(1).default('proj_default'),
  engine: z.enum(['breeze-local', 'breeze-api']).default('breeze-api'),
  languageCode: z.string().trim().length(2).default('zh'),
  refs: z
    .array(
      z.object({
        sceneKey: z.string().trim().min(1),
        label: z.string().trim().min(1),
        assetId: z.string().trim().min(1),
        refText: z.string().trim().min(1),
      }),
    )
    .min(1, '至少需要提供 1 段参考音频')
    .max(5),
  auditionText: z.string().trim().max(400).optional(),
});

function splitIntoAuditionLines(customText?: string): Array<{ text: string; pauseSec: number }> {
  if (!customText || !customText.trim()) return DEFAULT_AUDITION_LINES;
  const parts = customText
    .split(/(?<=[。！？!?；;\n])/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return DEFAULT_AUDITION_LINES;
  return parts.map((text, idx) => ({
    text,
    pauseSec: idx === parts.length - 1 ? 0.3 : 0.32,
  }));
}

kaikouRouter.post('/audition', async (req, res) => {
  const parsed = auditionSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid audition payload' });
    return;
  }

  const { projectId, engine, languageCode, refs, auditionText } = parsed.data;
  const lines = splitIntoAuditionLines(auditionText);
  const tempDir = path.join(config.tempDir, 'kaikou-audition', crypto.randomUUID().slice(0, 8));
  fs.mkdirSync(tempDir, { recursive: true });

  const candidates: Array<{
    blindLabel: string;
    sceneKey: string;
    sceneLabel: string;
    refAssetId: string;
    refText: string;
    auditionAssetId: string;
    audioUrl: string;
    durationSec: number;
    cloudVoiceId?: string | null;
  }> = [];

  // Track temporary cloud voices created during Scheme B audition so we clean them all up on any error
  const createdTempCloudVoiceIds: string[] = [];

  try {
    for (const ref of refs) {
      const refRow = db
        .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
        .get(ref.assetId, projectId) as Record<string, unknown> | undefined;
      if (!refRow) {
        throw new Error(`找不到参考音频：${ref.assetId}`);
      }
      const refPath = resolveStoragePath(mapAssetRow(refRow).storageKey);
      if (!fs.existsSync(refPath)) {
        throw new Error(`参考音频文件缺失：${ref.assetId}`);
      }

      let cloudVoiceId: string | null = null;
      if (engine === 'breeze-api') {
        const tmpName = `盲听临时_${ref.label}_${crypto.randomUUID().slice(0, 4)}`;
        const cloned = await cloneAndSaveLocalAudioToBreezeCloud({
          filePath: refPath,
          voiceName: tmpName,
          description: `Kaikou Scheme B temporary blind audition (${ref.label})`,
          languageCode,
        });
        cloudVoiceId = cloned.voice.voiceId;
        createdTempCloudVoiceIds.push(cloned.voice.voiceId);
      }

      const lineSpecs: Array<{ path: string; pauseSec: number }> = [];
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const synth = await generateNarrationAudio({
          projectId,
          text: line.text,
          engine,
          ...(engine === 'breeze-api'
            ? {
                cloudVoiceId: cloudVoiceId || undefined,
                cloudModelId: 'breeze-tts-2' as const,
                languageCode,
                useSpeakerBoost: true,
                withTimestamps: false,
                speed: 1.0,
                paragraphPauseMs: 0,
                normalizeLoudness: false,
              }
            : {
                mode: 'clone' as const,
                refAudioPath: refPath,
                refText: ref.refText,
                cfgScale: 4.0,
                temperature: 0.85,
                depthTemperature: 0.85,
                repetitionPenalty: 1.1,
                seed: 4040 + i,
                speed: 1.0,
                paragraphPauseMs: 0,
                normalizeLoudness: false,
              }),
        });
        lineSpecs.push({
          path: resolveStoragePath(synth.storageKey),
          pauseSec: line.pauseSec,
        });
      }

      const specPath = path.join(tempDir, `spec_${ref.sceneKey}.json`);
      fs.writeFileSync(specPath, JSON.stringify({ lines: lineSpecs }), 'utf8');

      const outAssetId = `ast_${crypto.randomUUID().slice(0, 12)}`;
      const outStorageKey = `projects/${projectId}/assets/${outAssetId}.wav`;
      const outPath = resolveStoragePath(outStorageKey);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });

      let durationSec = 0;
      try {
        const stitched = await runKaikouDsp<{ ok: boolean; durationSec: number }>([
          'stitch',
          '--spec',
          specPath,
          '--output',
          outPath,
        ]);
        durationSec = stitched.durationSec;
      } catch {
        // Fallback stitch with ffmpeg when Python kaikou DSP is not installed on low-spec machines
        const ffArgs: string[] = ['-y'];
        const filterParts: string[] = [];
        const labels: string[] = [];
        let inputIdx = 0;
        for (const item of lineSpecs) {
          ffArgs.push('-i', item.path);
          filterParts.push(
            `[${inputIdx}:a]aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono[a${inputIdx}]`,
          );
          labels.push(`[a${inputIdx}]`);
          inputIdx += 1;
          if (item.pauseSec > 0.05) {
            ffArgs.push(
              '-f',
              'lavfi',
              '-t',
              item.pauseSec.toFixed(3),
              '-i',
              'anullsrc=r=44100:cl=mono',
            );
            filterParts.push(
              `[${inputIdx}:a]aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono[a${inputIdx}]`,
            );
            labels.push(`[a${inputIdx}]`);
            inputIdx += 1;
          }
        }
        filterParts.push(`${labels.join('')}concat=n=${labels.length}:v=0:a=1[out]`);
        ffArgs.push(
          '-filter_complex',
          filterParts.join(';'),
          '-map',
          '[out]',
          '-acodec',
          'pcm_s16le',
          '-ar',
          '44100',
          '-ac',
          '1',
          outPath,
        );
        await execFileAsync(FFMPEG_BIN, ffArgs, { timeout: 60_000 });
      }

      const probe = await probeMedia(outPath);
      if (!durationSec && probe.durationMs) {
        durationSec = Math.round((probe.durationMs / 1000) * 100) / 100;
      }
      const now = new Date().toISOString();

      db.prepare(
        `INSERT INTO assets (
          id, project_id, kind, name, mime_type, storage_key, sha256,
          size_bytes, duration_ms, status, created_at
        ) VALUES (?, ?, 'audio', ?, 'audio/wav', ?, ?, ?, ?, 'ready', ?)`,
      ).run(
        outAssetId,
        projectId,
        `kaikou盲听_${ref.label}_${outAssetId.slice(-4)}.wav`,
        outStorageKey,
        probe.sha256,
        probe.sizeBytes,
        probe.durationMs ?? Math.round(durationSec * 1000),
        now,
      );

      candidates.push({
        blindLabel: '',
        sceneKey: ref.sceneKey,
        sceneLabel: ref.label,
        refAssetId: ref.assetId,
        refText: ref.refText,
        auditionAssetId: outAssetId,
        audioUrl: createDownloadUrl(outStorageKey, 3600),
        durationSec,
        ...(cloudVoiceId ? { cloudVoiceId } : {}),
      });
    }

    // Fisher-Yates shuffle for true blind audition
    for (let i = candidates.length - 1; i > 0; i -= 1) {
      const j = crypto.randomInt(0, i + 1);
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }
    const letters = ['A', 'B', 'C', 'D', 'E'];
    candidates.forEach((c, idx) => {
      c.blindLabel = `盲听候选 ${letters[idx] || idx + 1}`;
    });

    res.json({
      engine,
      auditionScript: lines.map((l) => l.text).join(''),
      candidates,
    });
  } catch (err) {
    // Cleanup any temporary cloud voices created before the failure so no voice slots are leaked
    for (const vid of createdTempCloudVoiceIds) {
      await deleteBreezeCloudVoice(vid).catch(() => {});
    }
    if (err instanceof BreezeCloudApiError) {
      res.status(err.statusCode).json({
        error: `云端克隆试听失败：${err.message}`,
        errorCode: err.code,
        ...(err.requestId ? { requestId: err.requestId } : {}),
      });
      return;
    }
    res.status(500).json({
      error: `kaikou 克隆试听失败：${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const cleanupCloudAuditionSchema = z.object({
  cloudVoiceIds: z.array(z.string().trim().min(1)).max(10),
});

kaikouRouter.post('/audition/cleanup', async (req, res) => {
  const parsed = cleanupCloudAuditionSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid cleanup payload' });
    return;
  }
  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  for (const vid of parsed.data.cloudVoiceIds) {
    try {
      await deleteBreezeCloudVoice(vid);
      deletedIds.push(vid);
    } catch {
      failedIds.push(vid);
    }
  }
  res.json({ deletedIds, failedIds });
});

// Saved Cloned Voices (persistent voice bank)
kaikouRouter.get('/voices', (req, res) => {
  const projectId = req.query.projectId ? String(req.query.projectId) : 'proj_default';
  const rows = db
    .prepare('SELECT * FROM saved_voices WHERE project_id = ? ORDER BY created_at DESC')
    .all(projectId) as Record<string, unknown>[];

  const voices = rows.map((r) => {
    const refAssetRow = db
      .prepare('SELECT * FROM assets WHERE id = ?')
      .get(String(r.ref_asset_id)) as Record<string, unknown> | undefined;
    const auditionRow = r.audition_asset_id
      ? (db.prepare('SELECT * FROM assets WHERE id = ?').get(String(r.audition_asset_id)) as
          | Record<string, unknown>
          | undefined)
      : undefined;
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      name: String(r.name),
      sceneLabel: String(r.scene_label || ''),
      refAssetId: String(r.ref_asset_id),
      refText: String(r.ref_text || ''),
      refAudioUrl: refAssetRow
        ? createDownloadUrl(mapAssetRow(refAssetRow).storageKey, 3600)
        : null,
      auditionAssetId: r.audition_asset_id ? String(r.audition_asset_id) : null,
      auditionAudioUrl: auditionRow
        ? createDownloadUrl(mapAssetRow(auditionRow).storageKey, 3600)
        : null,
      avatarProfileId: r.avatar_profile_id ? String(r.avatar_profile_id) : null,
      breezeCloudVoiceId: r.breeze_cloud_voice_id ? String(r.breeze_cloud_voice_id) : null,
      createdAt: String(r.created_at),
    };
  });

  res.json({ voices });
});

const saveVoiceSchema = z.object({
  projectId: z.string().trim().min(1).default('proj_default'),
  name: z.string().trim().min(1, '音色名称不能为空').max(60),
  sceneLabel: z.string().trim().max(40).default('自定义'),
  refAssetId: z.string().trim().min(1),
  refText: z.string().trim().min(1, '参考音频逐字稿不能为空'),
  auditionAssetId: z.string().trim().min(1).nullable().optional(),
  avatarProfileId: z.string().trim().min(1).nullable().optional(),
  breezeCloudVoiceId: z.string().trim().min(1).nullable().optional(),
  discardCloudVoiceIds: z.array(z.string().trim().min(1)).max(10).optional(),
});

kaikouRouter.post('/voices', async (req, res) => {
  const parsed = saveVoiceSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid save voice payload' });
    return;
  }

  const d = parsed.data;
  const id = `voc_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO saved_voices (
      id, project_id, name, scene_label, ref_asset_id, ref_text,
      audition_asset_id, avatar_profile_id, breeze_cloud_voice_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    d.projectId,
    d.name,
    d.sceneLabel,
    d.refAssetId,
    d.refText,
    d.auditionAssetId ?? null,
    d.avatarProfileId ?? null,
    d.breezeCloudVoiceId ?? null,
    now,
  );

  // Scheme B cleanup: rename winning cloud voice nicely & auto-delete unselected temp cloud voices
  const discardedCloudVoiceIds: string[] = [];
  if (d.breezeCloudVoiceId) {
    await renameBreezeCloudVoice(d.breezeCloudVoiceId, d.name);
  }
  if (d.discardCloudVoiceIds && d.discardCloudVoiceIds.length > 0) {
    for (const vid of d.discardCloudVoiceIds) {
      if (vid && vid !== d.breezeCloudVoiceId) {
        try {
          await deleteBreezeCloudVoice(vid);
          discardedCloudVoiceIds.push(vid);
        } catch {
          // non-fatal cleanup error
        }
      }
    }
  }

  let updatedProfile = null;
  if (d.avatarProfileId) {
    try {
      const upd = await updateAvatarProfile(d.avatarProfileId, {
        voiceAssetId: d.refAssetId,
        voiceRefText: d.refText,
      });
      updatedProfile = upd.profile;
    } catch {
      // non-fatal if profile binding fails
    }
  }

  res.status(201).json({
    voice: {
      id,
      projectId: d.projectId,
      name: d.name,
      sceneLabel: d.sceneLabel,
      refAssetId: d.refAssetId,
      refText: d.refText,
      auditionAssetId: d.auditionAssetId ?? null,
      avatarProfileId: d.avatarProfileId ?? null,
      breezeCloudVoiceId: d.breezeCloudVoiceId ?? null,
      createdAt: now,
    },
    updatedProfile,
    discardedCloudVoiceIds,
  });
});

kaikouRouter.post('/voices/:voiceId/sync-cloud', async (req, res) => {
  const row = db
    .prepare('SELECT * FROM saved_voices WHERE id = ?')
    .get(req.params.voiceId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Saved voice not found' });
    return;
  }

  const refAssetId = String(row.ref_asset_id);
  const assetRow = db
    .prepare('SELECT * FROM assets WHERE id = ?')
    .get(refAssetId) as Record<string, unknown> | undefined;
  if (!assetRow) {
    res.status(404).json({ error: `找不到参考音频素材：${refAssetId}` });
    return;
  }
  const refPath = resolveStoragePath(mapAssetRow(assetRow).storageKey);
  if (!fs.existsSync(refPath)) {
    res.status(404).json({ error: '参考音频文件不存在' });
    return;
  }

  try {
    const languageCode = req.body?.languageCode ? String(req.body.languageCode) : 'zh';
    const cloned = await cloneAndSaveLocalAudioToBreezeCloud({
      filePath: refPath,
      voiceName: String(row.name || '我的克隆音色'),
      description: String(row.scene_label || ''),
      languageCode,
    });
    db.prepare('UPDATE saved_voices SET breeze_cloud_voice_id = ? WHERE id = ?').run(
      cloned.voice.voiceId,
      req.params.voiceId,
    );
    res.json({
      synced: true,
      breezeCloudVoiceId: cloned.voice.voiceId,
      cloudVoice: cloned.voice,
    });
  } catch (err) {
    if (err instanceof BreezeCloudApiError) {
      res.status(err.statusCode).json({
        error: err.message,
        errorCode: err.code,
        ...(err.requestId ? { requestId: err.requestId } : {}),
      });
      return;
    }
    res.status(500).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

kaikouRouter.delete('/voices/:voiceId', async (req, res) => {
  const existing = db
    .prepare('SELECT breeze_cloud_voice_id FROM saved_voices WHERE id = ?')
    .get(req.params.voiceId) as { breeze_cloud_voice_id?: string | null } | undefined;
  const info = db
    .prepare('DELETE FROM saved_voices WHERE id = ?')
    .run(req.params.voiceId);
  if (!info.changes) {
    res.status(404).json({ error: 'Saved voice not found' });
    return;
  }
  let cloudDeleted = false;
  if (req.query.deleteCloud === 'true' && existing?.breeze_cloud_voice_id) {
    try {
      await deleteBreezeCloudVoice(existing.breeze_cloud_voice_id);
      cloudDeleted = true;
    } catch {
      // non-fatal
    }
  }
  res.json({ deleted: true, cloudDeleted });
});
