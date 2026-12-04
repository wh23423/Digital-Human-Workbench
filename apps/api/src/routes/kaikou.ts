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
import { buildPythonCandidates, detectBestPython } from '../python-runtime.js';
import { createDownloadUrl, resolveStoragePath } from '../storage.js';
import { createZipBuffer, extractZipBuffer } from '../zip-util.js';
import { mapAssetRow } from './workbench.js';

const execFileAsync = promisify(execFile);

export const kaikouRouter: express.Router = express.Router();

const TEMP_CLOUD_VOICE_TTL_MS = 2 * 60 * 60 * 1000;
const trackedTempCloudVoices = new Map<string, number>();

function registerTempCloudVoice(voiceId: string): void {
  const now = Date.now();
  for (const [id, exp] of trackedTempCloudVoices.entries()) {
    if (exp <= now) trackedTempCloudVoices.delete(id);
  }
  trackedTempCloudVoices.set(voiceId, now + TEMP_CLOUD_VOICE_TTL_MS);
}

function isTrackedTempCloudVoice(voiceId: string): boolean {
  const exp = trackedTempCloudVoices.get(voiceId);
  if (exp === undefined) return false;
  if (exp <= Date.now()) {
    trackedTempCloudVoices.delete(voiceId);
    return false;
  }
  return true;
}

function getKaikouDspScript(): string {
  return path.join(config.repoRoot, 'apps/api/scripts/kaikou_dsp.py');
}

async function runKaikouDsp<T>(args: string[]): Promise<T> {
  const script = getKaikouDspScript();
  const preferred = await detectBestPython({
    breezePython: config.breezePython,
    preferDspReady: true,
  });
  const candidates = preferred
    ? [
        { command: preferred.command, argsPrefix: preferred.argsPrefix },
        ...buildPythonCandidates(config.breezePython),
      ]
    : buildPythonCandidates(config.breezePython);

  let lastErr: unknown;
  for (const cand of candidates) {
    try {
      const { stdout } = await execFileAsync(
        cand.command,
        [...cand.argsPrefix, script, ...args],
        {
          maxBuffer: 4 * 1024 * 1024,
          timeout: 120_000,
          windowsHide: true,
        },
      );
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const lastLine = lines[lines.length - 1] || '{}';
      return JSON.parse(lastLine) as T;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      lastErr = err;
      if (code === 'ENOENT') continue;
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Python runtime not found');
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
  if (!srcAsset.mimeType.startsWith('audio/') && !srcAsset.mimeType.startsWith('video/')) {
    res.status(400).json({ error: '请选择有效的音频或视频素材进行音质精修' });
    return;
  }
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
    console.error('[kaikou/clean-ref] Failed:', err);
    if (fs.existsSync(dstPath)) {
      try {
        fs.rmSync(dstPath, { force: true });
      } catch {
        // ignore
      }
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const errCode = (err as NodeJS.ErrnoException)?.code;
    const isMissingDsp =
      errCode === 'ENOENT' ||
      rawMsg.includes('Python runtime not found') ||
      rawMsg.includes('ModuleNotFoundError') ||
      rawMsg.includes('No module named');
    if (isMissingDsp) {
      res.status(422).json({
        code: 'KAIKOU_DSP_NOT_INSTALLED',
        error:
          '本机未安装 Python 音质精修依赖（librosa / pyloudnorm / soundfile / scipy），请执行 pip install librosa pyloudnorm soundfile scipy 后重试，或跳过精修直接使用原始参考音频。',
      });
      return;
    }
    const isMediaError =
      rawMsg.includes('Invalid data') ||
      rawMsg.includes('does not contain any stream') ||
      rawMsg.includes('ffmpeg') ||
      rawMsg.includes('ffprobe');
    res.status(isMediaError ? 400 : 500).json({
      error: isMediaError
        ? '音频解码或格式转换失败，请确认上传的是有效音频文件'
        : '音质精修处理失败，请检查本地音频环境后重试',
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
        res.status(404).json({ error: `找不到参考音频素材：${ref.assetId}` });
        return;
      }
      const refPath = resolveStoragePath(mapAssetRow(refRow).storageKey);
      if (!fs.existsSync(refPath)) {
        res.status(404).json({ error: `参考音频文件缺失：${ref.assetId}` });
        return;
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
        registerTempCloudVoice(cloned.voice.voiceId);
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
    console.error('[kaikou/audition] Failed:', err);
    res.status(500).json({
      error: '克隆试听生成失败，请检查参考音频与语音引擎状态后重试',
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
  const rejectedIds: string[] = [];
  for (const vid of parsed.data.cloudVoiceIds) {
    if (!isTrackedTempCloudVoice(vid)) {
      rejectedIds.push(vid);
      continue;
    }
    try {
      await deleteBreezeCloudVoice(vid);
      trackedTempCloudVoices.delete(vid);
      deletedIds.push(vid);
    } catch {
      failedIds.push(vid);
    }
  }
  if (parsed.data.cloudVoiceIds.length > 0 && deletedIds.length === 0 && failedIds.length === 0 && rejectedIds.length > 0) {
    res.status(403).json({
      code: 'FORBIDDEN_VOICE_CLEANUP',
      error: '只能清理本次试听流程创建的临时云端音色',
      deletedIds,
      failedIds,
      rejectedIds,
    });
    return;
  }
  res.json({ deletedIds, failedIds, rejectedIds });
});

// Saved Cloned Voices (persistent voice bank, shared across projects with current project prioritized)
kaikouRouter.get('/voices', (req, res) => {
  const projectId = req.query.projectId ? String(req.query.projectId) : 'proj_default';
  const scope = req.query.scope === 'project' ? 'project' : 'all';
  const rows =
    scope === 'project'
      ? (db
          .prepare('SELECT * FROM saved_voices WHERE project_id = ? ORDER BY created_at DESC')
          .all(projectId) as Record<string, unknown>[])
      : (db
          .prepare(
            `SELECT * FROM saved_voices
             ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END, created_at DESC`,
          )
          .all(projectId) as Record<string, unknown>[]);

  const voices = rows.map((r) => {
    const refAssetRow = db
      .prepare('SELECT * FROM assets WHERE id = ?')
      .get(String(r.ref_asset_id)) as Record<string, unknown> | undefined;
    const auditionRow = r.audition_asset_id
      ? (db.prepare('SELECT * FROM assets WHERE id = ?').get(String(r.audition_asset_id)) as
          | Record<string, unknown>
          | undefined)
      : undefined;
    let rawSceneRefs: Array<{
      sceneKey: string;
      label: string;
      refAssetId: string;
      refText: string;
      auditionAssetId?: string | null;
      breezeCloudVoiceId?: string | null;
    }> = [];
    try {
      const parsedRefs = JSON.parse(String(r.scene_refs_json || '[]'));
      if (Array.isArray(parsedRefs)) {
        rawSceneRefs = parsedRefs;
      }
    } catch {
      rawSceneRefs = [];
    }
    const sceneRefs = rawSceneRefs
      .filter((s) => s && typeof s.refAssetId === 'string' && s.refAssetId)
      .map((s) => {
        const sRefRow = db
          .prepare('SELECT * FROM assets WHERE id = ?')
          .get(s.refAssetId) as Record<string, unknown> | undefined;
        const sAudRow = s.auditionAssetId
          ? (db.prepare('SELECT * FROM assets WHERE id = ?').get(s.auditionAssetId) as
              | Record<string, unknown>
              | undefined)
          : undefined;
        return {
          sceneKey: String(s.sceneKey || 'custom'),
          label: String(s.label || '参考音'),
          refAssetId: String(s.refAssetId),
          refText: String(s.refText || ''),
          refAudioUrl: sRefRow ? createDownloadUrl(mapAssetRow(sRefRow).storageKey, 3600) : null,
          auditionAssetId: s.auditionAssetId ? String(s.auditionAssetId) : null,
          auditionAudioUrl: sAudRow
            ? createDownloadUrl(mapAssetRow(sAudRow).storageKey, 3600)
            : null,
          breezeCloudVoiceId: s.breezeCloudVoiceId ? String(s.breezeCloudVoiceId) : null,
        };
      });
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
      sceneRefs,
      createdAt: String(r.created_at),
    };
  });

  res.json({ voices });
});

const sceneRefInputSchema = z.object({
  sceneKey: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(40),
  refAssetId: z.string().trim().min(1),
  refText: z.string().trim().min(1),
  auditionAssetId: z.string().trim().min(1).nullable().optional(),
  breezeCloudVoiceId: z.string().trim().min(1).nullable().optional(),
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
  sceneRefs: z.array(sceneRefInputSchema).max(5).optional(),
});

kaikouRouter.post('/voices', async (req, res) => {
  try {
    const parsed = saveVoiceSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid save voice payload' });
      return;
    }

    const d = parsed.data;
    const projectExists = db.prepare('SELECT id FROM projects WHERE id = ?').get(d.projectId);
    if (!projectExists) {
      res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: `项目不存在：${d.projectId}` });
      return;
    }
    const refAssetExists = db.prepare('SELECT id FROM assets WHERE id = ?').get(d.refAssetId);
    if (!refAssetExists) {
      res.status(404).json({ code: 'ASSET_NOT_FOUND', error: `参考音频素材不存在：${d.refAssetId}` });
      return;
    }
    if (d.auditionAssetId) {
      const auditionExists = db.prepare('SELECT id FROM assets WHERE id = ?').get(d.auditionAssetId);
      if (!auditionExists) {
        res.status(404).json({ code: 'ASSET_NOT_FOUND', error: `试听素材不存在：${d.auditionAssetId}` });
        return;
      }
    }
    if (d.avatarProfileId) {
      const profileExists = db.prepare('SELECT id FROM avatar_profiles WHERE id = ?').get(d.avatarProfileId);
      if (!profileExists) {
        res.status(404).json({ code: 'AVATAR_PROFILE_NOT_FOUND', error: `形象档案不存在：${d.avatarProfileId}` });
        return;
      }
    }

    const id = `voc_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    const normalizedSceneRefs =
      d.sceneRefs && d.sceneRefs.length > 0
        ? d.sceneRefs
        : [
            {
              sceneKey: 'default',
              label: d.sceneLabel || '主参考',
              refAssetId: d.refAssetId,
              refText: d.refText,
              auditionAssetId: d.auditionAssetId ?? null,
              breezeCloudVoiceId: d.breezeCloudVoiceId ?? null,
            },
          ];

    db.prepare(
      `INSERT INTO saved_voices (
        id, project_id, name, scene_label, ref_asset_id, ref_text,
        audition_asset_id, avatar_profile_id, breeze_cloud_voice_id, scene_refs_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      JSON.stringify(normalizedSceneRefs),
      now,
    );

    // Scheme B cleanup: rename winning cloud voice nicely & auto-delete unselected temp cloud voices
    const discardedCloudVoiceIds: string[] = [];
    let cloudRenamed: boolean | undefined;
    let cloudRenameWarning: string | undefined;
    if (d.breezeCloudVoiceId) {
      trackedTempCloudVoices.delete(d.breezeCloudVoiceId);
      cloudRenamed = await renameBreezeCloudVoice(d.breezeCloudVoiceId, d.name);
      if (!cloudRenamed) {
        cloudRenameWarning = '本地音色已保存，但云端音色重命名失败，请在云端音色库中手动检查。';
      }
    }
    if (d.discardCloudVoiceIds && d.discardCloudVoiceIds.length > 0) {
      for (const vid of d.discardCloudVoiceIds) {
        if (vid && vid !== d.breezeCloudVoiceId && isTrackedTempCloudVoice(vid)) {
          try {
            await deleteBreezeCloudVoice(vid);
            trackedTempCloudVoices.delete(vid);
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
        sceneRefs: normalizedSceneRefs,
        createdAt: now,
      },
      updatedProfile,
      discardedCloudVoiceIds,
      ...(cloudRenamed !== undefined ? { cloudRenamed } : {}),
      ...(cloudRenameWarning ? { cloudRenameWarning } : {}),
    });
  } catch (err) {
    console.error('[kaikou/voices] Save failed:', err);
    res.status(500).json({ error: '保存音色失败，请稍后重试' });
  }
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

function sanitizeExportFilename(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

kaikouRouter.get('/voices/:voiceId/export', (req, res) => {
  const row = db
    .prepare('SELECT * FROM saved_voices WHERE id = ?')
    .get(req.params.voiceId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: '找不到指定的克隆音色' });
    return;
  }

  const format = req.query.format === 'wav' ? 'wav' : 'zip';
  const includeCloudId = req.query.includeCloudId === '1' || req.query.includeCloudId === 'true';
  const voiceName = String(row.name || 'cloned_voice');
  const safeBase = sanitizeExportFilename(voiceName, String(row.id));

  const mainRefAssetRow = db
    .prepare('SELECT * FROM assets WHERE id = ?')
    .get(String(row.ref_asset_id)) as Record<string, unknown> | undefined;
  if (!mainRefAssetRow) {
    res.status(404).json({ error: '主参考音频素材记录缺失' });
    return;
  }
  const mainRefAsset = mapAssetRow(mainRefAssetRow);
  const mainRefPath = resolveStoragePath(mainRefAsset.storageKey);
  if (!fs.existsSync(mainRefPath)) {
    res.status(404).json({ error: '主参考音频文件在本地磁盘中不存在' });
    return;
  }

  if (format === 'wav') {
    const ext = path.extname(mainRefPath) || '.wav';
    const fileName = `${safeBase}${ext}`;
    res.setHeader('Content-Type', mainRefAsset.mimeType || 'audio/wav');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="voice${ext}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    );
    res.sendFile(mainRefPath);
    return;
  }

  // Build portable .dhvoice.zip containing all scene refs + transcripts + optional audition + manifest
  let rawSceneRefs: Array<{
    sceneKey: string;
    label: string;
    refAssetId: string;
    refText: string;
    auditionAssetId?: string | null;
    breezeCloudVoiceId?: string | null;
  }> = [];
  try {
    const parsed = JSON.parse(String(row.scene_refs_json || '[]'));
    if (Array.isArray(parsed)) rawSceneRefs = parsed;
  } catch {
    rawSceneRefs = [];
  }
  if (rawSceneRefs.length === 0) {
    rawSceneRefs = [
      {
        sceneKey: 'default',
        label: String(row.scene_label || '主参考'),
        refAssetId: String(row.ref_asset_id),
        refText: String(row.ref_text || ''),
        auditionAssetId: row.audition_asset_id ? String(row.audition_asset_id) : null,
        breezeCloudVoiceId: row.breeze_cloud_voice_id ? String(row.breeze_cloud_voice_id) : null,
      },
    ];
  }

  const zipEntries: Array<{ name: string; data: Buffer; compress?: boolean }> = [];
  const manifestScenes: Array<{
    sceneKey: string;
    label: string;
    audioFile: string;
    textFile: string;
    refText: string;
    isDefault: boolean;
  }> = [];

  const usedKeys = new Set<string>();
  for (let i = 0; i < rawSceneRefs.length; i += 1) {
    const sr = rawSceneRefs[i];
    const assetRow = db
      .prepare('SELECT * FROM assets WHERE id = ?')
      .get(sr.refAssetId) as Record<string, unknown> | undefined;
    if (!assetRow) continue;
    const assetPath = resolveStoragePath(mapAssetRow(assetRow).storageKey);
    if (!fs.existsSync(assetPath)) continue;

    let sk = sanitizeExportFilename(sr.sceneKey || `scene_${i + 1}`, `scene_${i + 1}`);
    if (usedKeys.has(sk)) sk = `${sk}_${i + 1}`;
    usedKeys.add(sk);

    const ext = path.extname(assetPath) || '.wav';
    const audioEntry = `refs/${sk}/ref${ext}`;
    const textEntry = `refs/${sk}/ref.txt`;

    zipEntries.push({ name: audioEntry, data: fs.readFileSync(assetPath), compress: false });
    zipEntries.push({ name: textEntry, data: Buffer.from(sr.refText || '', 'utf8'), compress: true });
    manifestScenes.push({
      sceneKey: sk,
      label: sr.label || sk,
      audioFile: audioEntry,
      textFile: textEntry,
      refText: sr.refText || '',
      isDefault: sr.refAssetId === String(row.ref_asset_id),
    });
  }

  if (manifestScenes.length === 0) {
    res.status(404).json({ error: '该音色关联的参考音频文件已丢失，无法导出' });
    return;
  }

  let auditionEntry: string | null = null;
  if (row.audition_asset_id) {
    const audRow = db
      .prepare('SELECT * FROM assets WHERE id = ?')
      .get(String(row.audition_asset_id)) as Record<string, unknown> | undefined;
    if (audRow) {
      const audPath = resolveStoragePath(mapAssetRow(audRow).storageKey);
      if (fs.existsSync(audPath)) {
        const ext = path.extname(audPath) || '.wav';
        auditionEntry = `audition/preview${ext}`;
        zipEntries.push({ name: auditionEntry, data: fs.readFileSync(audPath), compress: false });
      }
    }
  }

  const manifest = {
    schemaVersion: 1,
    format: 'dhvoice',
    exportedAt: new Date().toISOString(),
    name: voiceName,
    sceneLabel: String(row.scene_label || ''),
    refText: String(row.ref_text || ''),
    ...(includeCloudId && row.breeze_cloud_voice_id
      ? { breezeCloudVoiceId: String(row.breeze_cloud_voice_id) }
      : {}),
    recommendedParams: {
      cfgScale: 4.0,
      temperature: 0.85,
      depthTemperature: 0.85,
      repetitionPenalty: 1.1,
    },
    auditionFile: auditionEntry,
    scenes: manifestScenes,
  };

  zipEntries.unshift({
    name: 'voice-pack.json',
    data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
    compress: true,
  });
  zipEntries.push({
    name: 'README.txt',
    data: Buffer.from(
      [
        `数字人工作台 · 便携克隆音色包 (${voiceName})`,
        '==============================================',
        '1. 本压缩包包含完整精修参考音频 (refs/*/ref.wav) 与对应逐字稿 (refs/*/ref.txt)。',
        '2. 跨设备/重装工作台时，在步骤 2「我的音色库」点击「导入音色包」选择本 ZIP 即可一键恢复。',
        '3. refs/ 下的音频与逐字稿也可直接用于 Breeze TTS 2 命令行、IndexTTS、CosyVoice、F5-TTS 等开源零样本克隆引擎。',
        '',
      ].join('\r\n'),
      'utf8',
    ),
    compress: true,
  });

  const zipBuf = createZipBuffer(zipEntries);
  const zipFileName = `${safeBase}.dhvoice.zip`;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Length', String(zipBuf.length));
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="voice-pack.dhvoice.zip"; filename*=UTF-8''${encodeURIComponent(zipFileName)}`,
  );
  res.send(zipBuf);
});

const voicePackManifestSchema = z.object({
  schemaVersion: z.number().int().min(1).max(10).default(1),
  name: z.string().trim().min(1).max(60),
  sceneLabel: z.string().trim().max(40).default('导入音色'),
  refText: z.string().trim().optional(),
  breezeCloudVoiceId: z.string().trim().max(120).nullable().optional(),
  auditionFile: z.string().trim().nullable().optional(),
  scenes: z
    .array(
      z.object({
        sceneKey: z.string().trim().min(1).max(40),
        label: z.string().trim().min(1).max(40),
        audioFile: z.string().trim().min(1),
        textFile: z.string().trim().optional(),
        refText: z.string().trim().optional(),
        isDefault: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(5),
});

kaikouRouter.post(
  '/voices/import',
  express.raw({
    type: ['application/zip', 'application/octet-stream', 'application/x-zip-compressed'],
    limit: '100mb',
  }),
  async (req, res) => {
    try {
      const projectId = req.query.projectId ? String(req.query.projectId).trim() : 'proj_default';
      const projectExists = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
      if (!projectExists) {
        res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: `项目不存在：${projectId}` });
        return;
      }

      const rawBody = req.body;
      if (!Buffer.isBuffer(rawBody) || rawBody.length < 22) {
        res.status(400).json({ error: '请上传有效的 .dhvoice.zip 音色包文件' });
        return;
      }

      const entries = extractZipBuffer(rawBody);
      const entryMap = new Map(entries.map((e) => [e.name, e.data]));
      const manifestBuf = entryMap.get('voice-pack.json');
      if (!manifestBuf) {
        res.status(400).json({ error: '音色包缺少 voice-pack.json 清单文件' });
        return;
      }

      const parsedManifest = voicePackManifestSchema.safeParse(
        JSON.parse(manifestBuf.toString('utf8')),
      );
      if (!parsedManifest.success) {
        res.status(400).json({
          error: `音色包清单格式无效：${parsedManifest.error.issues[0]?.message || 'invalid manifest'}`,
        });
        return;
      }

      const manifest = parsedManifest.data;
      const now = new Date().toISOString();
      const importedScenes: Array<{
        sceneKey: string;
        label: string;
        refAssetId: string;
        refText: string;
        auditionAssetId: string | null;
        breezeCloudVoiceId: string | null;
      }> = [];

      let defaultRefAssetId = '';
      let defaultRefText = '';
      let defaultSceneLabel = manifest.sceneLabel || '导入音色';

      for (const sc of manifest.scenes) {
        const audioBuf = entryMap.get(sc.audioFile);
        if (!audioBuf || audioBuf.length < 64) {
          res.status(400).json({ error: `音色包缺少音频文件：${sc.audioFile}` });
          return;
        }
        const ext = path.extname(sc.audioFile).toLowerCase() || '.wav';
        const safeExt = /^\.(wav|mp3|m4a|flac|ogg|webm)$/.test(ext) ? ext : '.wav';
        const assetId = `ast_${crypto.randomUUID().slice(0, 12)}`;
        const storageKey = `projects/${projectId}/assets/${assetId}${safeExt}`;
        const dstPath = resolveStoragePath(storageKey);
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.writeFileSync(dstPath, audioBuf);

        const probe = await probeMedia(dstPath).catch(() => ({
          sha256: crypto.createHash('sha256').update(audioBuf).digest('hex'),
          sizeBytes: audioBuf.length,
          durationMs: 5000,
        }));
        const mimeType =
          safeExt === '.mp3'
            ? 'audio/mpeg'
            : safeExt === '.m4a'
              ? 'audio/mp4'
              : 'audio/wav';
        db.prepare(
          `INSERT INTO assets (
            id, project_id, kind, name, mime_type, storage_key, sha256,
            size_bytes, duration_ms, status, created_at
          ) VALUES (?, ?, 'audio', ?, ?, ?, ?, ?, ?, 'ready', ?)`,
        ).run(
          assetId,
          projectId,
          `${manifest.name}_${sc.label}${safeExt}`,
          mimeType,
          storageKey,
          probe.sha256,
          probe.sizeBytes,
          probe.durationMs ?? 5000,
          now,
        );

        const textFromFile = sc.textFile ? entryMap.get(sc.textFile)?.toString('utf8').trim() : '';
        const refText = (sc.refText || textFromFile || manifest.refText || '参考音频').trim();

        importedScenes.push({
          sceneKey: sc.sceneKey,
          label: sc.label,
          refAssetId: assetId,
          refText,
          auditionAssetId: null,
          breezeCloudVoiceId: null,
        });

        if (sc.isDefault || !defaultRefAssetId) {
          defaultRefAssetId = assetId;
          defaultRefText = refText;
          defaultSceneLabel = sc.label;
        }
      }

      let auditionAssetId: string | null = null;
      if (manifest.auditionFile && entryMap.has(manifest.auditionFile)) {
        const audBuf = entryMap.get(manifest.auditionFile)!;
        const ext = path.extname(manifest.auditionFile).toLowerCase() || '.wav';
        const safeExt = /^\.(wav|mp3|m4a|flac|ogg|webm)$/.test(ext) ? ext : '.wav';
        auditionAssetId = `ast_${crypto.randomUUID().slice(0, 12)}`;
        const storageKey = `projects/${projectId}/assets/${auditionAssetId}${safeExt}`;
        const dstPath = resolveStoragePath(storageKey);
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.writeFileSync(dstPath, audBuf);
        const probe = await probeMedia(dstPath).catch(() => ({
          sha256: crypto.createHash('sha256').update(audBuf).digest('hex'),
          sizeBytes: audBuf.length,
          durationMs: 5000,
        }));
        db.prepare(
          `INSERT INTO assets (
            id, project_id, kind, name, mime_type, storage_key, sha256,
            size_bytes, duration_ms, status, created_at
          ) VALUES (?, ?, 'audio', ?, 'audio/wav', ?, ?, ?, ?, 'ready', ?)`,
        ).run(
          auditionAssetId,
          projectId,
          `${manifest.name}_试听${safeExt}`,
          storageKey,
          probe.sha256,
          probe.sizeBytes,
          probe.durationMs ?? 5000,
          now,
        );
      }

      const voiceId = `voc_${crypto.randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO saved_voices (
          id, project_id, name, scene_label, ref_asset_id, ref_text,
          audition_asset_id, avatar_profile_id, breeze_cloud_voice_id, scene_refs_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      ).run(
        voiceId,
        projectId,
        manifest.name,
        defaultSceneLabel,
        defaultRefAssetId,
        defaultRefText,
        auditionAssetId,
        manifest.breezeCloudVoiceId ?? null,
        JSON.stringify(importedScenes),
        now,
      );

      res.status(201).json({
        voice: {
          id: voiceId,
          projectId,
          name: manifest.name,
          sceneLabel: defaultSceneLabel,
          refAssetId: defaultRefAssetId,
          refText: defaultRefText,
          auditionAssetId,
          avatarProfileId: null,
          breezeCloudVoiceId: manifest.breezeCloudVoiceId ?? null,
          sceneRefs: importedScenes,
          createdAt: now,
        },
      });
    } catch (err) {
      res.status(400).json({
        error: `导入音色包失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  },
);
