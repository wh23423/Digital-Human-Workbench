import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AssetRecord,
  AvatarChannel,
  HeyGenAvatarModel,
  HeyGenResolution,
} from '@dh/shared';
import {
  describeAvatarFallback,
  heygenClipDurationSec,
  heygenDurationBlocker,
} from '@dh/shared';
import { config } from '../config.js';
import { db } from '../db.js';
import {
  generateLocalAvatarClip,
  normalizeAvatarVideo,
  probeMedia,
  sliceAudio,
} from '../media.js';
import { createDownloadUrl, resolveStoragePath } from '../storage.js';
import {
  generateHeyGenDirectAvatarClip,
  getHeyGenConfig,
  getHeyGenPreflight,
  hasEffectiveHeyGenKey,
  HEYGEN_USAGE_SPEC,
} from './heygen.js';

export type ResolvedAvatarChannel = Exclude<AvatarChannel, 'auto'>;

export class AvatarProviderError extends Error {
  statusCode: number;
  code: string;
  channel: ResolvedAvatarChannel;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    channel: ResolvedAvatarChannel,
  ) {
    super(message);
    this.name = 'AvatarProviderError';
    this.statusCode = statusCode;
    this.code = code;
    this.channel = channel;
  }
}

export interface AvatarStageEvent {
  stage: string;
  clipProgress: number;
  detail: string;
}

export interface AvatarClipRequest {
  projectId: string;
  portraitAsset: AssetRecord;
  narrationAsset: AssetRecord;
  startFrame: number;
  endFrame: number;
  fps: number;
  channel?: AvatarChannel;
  model?: HeyGenAvatarModel | string;
  resolution?: HeyGenResolution | string;
  performancePrompt?: string;
  heygenAssetId?: string | null;
  allowLocalFallback?: boolean;
  onHeyGenAssetIdResolved?: (assetId: string) => void;
  onProgress?: (event: AvatarStageEvent) => void;
}

export interface AvatarClipResult {
  assetId: string;
  cached: boolean;
  provider: string;
  providerJobId?: string | null;
  channelUsed: ResolvedAvatarChannel;
  durationMs: number;
  degraded?: boolean;
  degradedFrom?: ResolvedAvatarChannel | null;
  degradedReason?: string | null;
  fallback?: boolean;
  fallbackReason?: string | null;
  fallbackCode?: string | null;
}

async function tryFalHeyGenAvatar(params: {
  portraitAsset: AssetRecord;
  slicePath: string;
  outputPath: string;
}): Promise<{ ok: boolean; providerJobId?: string; error?: string }> {
  if (!config.falKey) {
    return { ok: false, error: 'FAL_KEY is not configured' };
  }
  try {
    const isLocalBase = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(
      config.publicApiBase,
    );
    let portraitUrl: string;
    if (isLocalBase) {
      const portraitAbsPath = resolveStoragePath(params.portraitAsset.storageKey);
      const imgBase64 = fs.readFileSync(portraitAbsPath).toString('base64');
      const imgMime = params.portraitAsset.mimeType || 'image/png';
      portraitUrl = `data:${imgMime};base64,${imgBase64}`;
    } else {
      portraitUrl = createDownloadUrl(params.portraitAsset.storageKey, 1800);
    }
    const audioBase64 = fs.readFileSync(params.slicePath).toString('base64');
    const audioDataUrl = `data:audio/wav;base64,${audioBase64}`;

    const falTimeoutMs = Math.max(10_000, Number(process.env.FAL_TIMEOUT_MS || 45_000));
    const submitResp = await fetch(
      'https://queue.fal.run/fal-ai/heygen/avatar-6/turbo/image-to-video',
      {
        method: 'POST',
        headers: {
          Authorization: `Key ${config.falKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          image_url: portraitUrl,
          audio_url: audioDataUrl,
          resolution: '1080p',
        }),
        signal: AbortSignal.timeout(falTimeoutMs),
      },
    );
    if (!submitResp.ok) {
      return {
        ok: false,
        error: `fal-heygen submit failed with HTTP ${submitResp.status}`,
      };
    }
    const queued = (await submitResp.json()) as {
      request_id?: string;
      status_url?: string;
      response_url?: string;
    };
    const requestId = queued.request_id;
    if (!queued.status_url || !queued.response_url) {
      return {
        ok: false,
        providerJobId: requestId,
        error: 'fal-heygen response missing status_url or response_url',
      };
    }

    let consecutivePollErrors = 0;
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const stResp = await fetch(queued.status_url, {
        headers: { Authorization: `Key ${config.falKey}` },
        signal: AbortSignal.timeout(falTimeoutMs),
      });
      if (!stResp.ok) {
        consecutivePollErrors += 1;
        if (stResp.status >= 400 && stResp.status < 500 && stResp.status !== 429) {
          return {
            ok: false,
            providerJobId: requestId,
            error: `fal-heygen status poll failed with HTTP ${stResp.status}`,
          };
        }
        if (consecutivePollErrors >= 5) {
          return {
            ok: false,
            providerJobId: requestId,
            error: `fal-heygen status poll failed ${consecutivePollErrors} times consecutively (last HTTP ${stResp.status})`,
          };
        }
        continue;
      }
      consecutivePollErrors = 0;
      const st = (await stResp.json()) as { status?: string };
      if (st.status === 'COMPLETED') {
        const resResp = await fetch(queued.response_url, {
          headers: { Authorization: `Key ${config.falKey}` },
          signal: AbortSignal.timeout(falTimeoutMs),
        });
        if (!resResp.ok) {
          return {
            ok: false,
            providerJobId: requestId,
            error: `fal-heygen result fetch failed with HTTP ${resResp.status}`,
          };
        }
        const resJson = (await resResp.json()) as { video?: { url?: string } };
        if (!resJson.video?.url) {
          return {
            ok: false,
            providerJobId: requestId,
            error: 'fal-heygen completed without video.url',
          };
        }
        const videoResp = await fetch(resJson.video.url, {
          signal: AbortSignal.timeout(120_000),
        });
        if (!videoResp.ok || !videoResp.body) {
          return {
            ok: false,
            providerJobId: requestId,
            error: `fal-heygen video download failed with HTTP ${videoResp.status}`,
          };
        }
        const maxFalVideoBytes = 500 * 1024 * 1024;
        const contentLength = Number(videoResp.headers.get('content-length'));
        if (Number.isFinite(contentLength) && contentLength > maxFalVideoBytes) {
          return {
            ok: false,
            providerJobId: requestId,
            error: `fal-heygen video exceeds max size (${contentLength} bytes)`,
          };
        }
        const reader = videoResp.body.getReader();
        const ws = fs.createWriteStream(params.outputPath);
        let downloaded = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              downloaded += value.byteLength;
              if (downloaded > maxFalVideoBytes) {
                ws.destroy();
                fs.rmSync(params.outputPath, { force: true });
                return {
                  ok: false,
                  providerJobId: requestId,
                  error: 'fal-heygen video download exceeded 500MB limit',
                };
              }
              ws.write(Buffer.from(value));
            }
          }
          await new Promise<void>((resolve, reject) => {
            ws.end(() => resolve());
            ws.on('error', reject);
          });
        } catch (dlErr) {
          ws.destroy();
          if (fs.existsSync(params.outputPath)) fs.rmSync(params.outputPath, { force: true });
          throw dlErr;
        }
        return { ok: true, providerJobId: requestId };
      }
      if (st.status === 'FAILED') {
        return {
          ok: false,
          providerJobId: requestId,
          error: 'fal-heygen job reported FAILED status',
        };
      }
    }
    return {
      ok: false,
      providerJobId: requestId,
      error: 'fal-heygen job polling timed out',
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildCacheKey(params: {
  portraitAsset: AssetRecord;
  audioSliceSha256: string;
  model: string;
  resolution: string;
  performancePrompt: string;
  channel: ResolvedAvatarChannel;
}): string {
  return crypto
    .createHash('sha256')
    .update(
      [
        params.portraitAsset.id,
        params.portraitAsset.sha256,
        params.audioSliceSha256,
        params.model,
        params.resolution,
        params.performancePrompt,
        params.channel,
      ].join('|'),
    )
    .digest('hex');
}

function findCachedClip(cacheKey: string):
  | {
      asset_id: string;
      provider: string;
      provider_job_id: string | null;
      duration_ms: number | null;
    }
  | undefined {
  return db
    .prepare(
      `SELECT c.asset_id, c.provider, c.provider_job_id, a.duration_ms
       FROM avatar_clip_cache c
       JOIN assets a ON a.id = c.asset_id
       WHERE c.cache_key = ? AND a.status = 'ready'`,
    )
    .get(cacheKey) as
    | {
        asset_id: string;
        provider: string;
        provider_job_id: string | null;
        duration_ms: number | null;
      }
    | undefined;
}

function providerFailureInput(err: unknown): {
  status?: number;
  code?: string;
  message?: string;
} {
  if (err && typeof err === 'object') {
    const rec = err as { statusCode?: unknown; code?: unknown; message?: unknown };
    return {
      status: typeof rec.statusCode === 'number' ? rec.statusCode : undefined,
      code: typeof rec.code === 'string' ? rec.code : undefined,
      message: typeof rec.message === 'string' ? rec.message : undefined,
    };
  }
  return { message: String(err) };
}

const inFlightAvatarClips = new Map<string, Promise<AvatarClipResult>>();

export async function getOrCreateAvatarClip(
  req: AvatarClipRequest,
): Promise<AvatarClipResult> {
  const requestedChannel: AvatarChannel = req.channel || 'auto';
  const heygenCfg = getHeyGenConfig();
  const heygenModel: HeyGenAvatarModel =
    req.model === 'heygen-avatar-6'
      ? 'heygen-avatar-6'
      : req.model === 'heygen-avatar-6-turbo'
        ? 'heygen-avatar-6-turbo'
        : heygenCfg.defaultModel;
  const heygenResolution: HeyGenResolution =
    req.resolution === '2k'
      ? '2k'
      : req.resolution === '1080p'
        ? '1080p'
        : heygenCfg.defaultResolution;

  const startSec = req.startFrame / req.fps;
  const durationSec = (req.endFrame - req.startFrame) / req.fps;
  const durationMs = Math.max(500, Math.round(durationSec * 1000));
  const realDurationSec = heygenClipDurationSec({
    startFrame: req.startFrame,
    endFrame: req.endFrame,
    fps: req.fps,
    narrationDurationMs: req.narrationAsset.durationMs,
  });
  const heygenWouldRun =
    requestedChannel === 'heygen-direct' ||
    (requestedChannel === 'auto' && hasEffectiveHeyGenKey());
  if (heygenWouldRun) {
    const durationBlock = heygenDurationBlocker(
      realDurationSec,
      HEYGEN_USAGE_SPEC.clipDurationRangeSec,
    );
    if (durationBlock) {
      throw new AvatarProviderError(422, 'HEYGEN_PREFLIGHT_BLOCKED', durationBlock, 'heygen-direct');
    }
  }

  const narrationPath = resolveStoragePath(req.narrationAsset.storageKey);
  const portraitPath = resolveStoragePath(req.portraitAsset.storageKey);

  const sliceTempDir = path.join(config.tempDir, 'avatar-slices');
  fs.mkdirSync(sliceTempDir, { recursive: true });
  const slicePath = path.join(
    sliceTempDir,
    `slice_${crypto.randomUUID().slice(0, 12)}.wav`,
  );

  try {
    await sliceAudio(narrationPath, slicePath, startSec, durationSec);
    const sliceBuf = fs.readFileSync(slicePath);
    const audioSliceSha256 = crypto
      .createHash('sha256')
      .update(sliceBuf)
      .digest('hex');

    const isExplicit = requestedChannel !== 'auto';
    let candidates: ResolvedAvatarChannel[];
    if (requestedChannel === 'heygen-direct') {
      candidates = ['heygen-direct'];
    } else if (requestedChannel === 'fal-heygen') {
      candidates = ['fal-heygen'];
    } else if (requestedChannel === 'local-ffmpeg') {
      candidates = ['local-ffmpeg'];
    } else {
      candidates = [];
      if (hasEffectiveHeyGenKey()) {
        candidates.push('heygen-direct');
      }
      if (config.falKey) {
        candidates.push('fal-heygen');
      }
      candidates.push('local-ffmpeg');
    }

    const getModelResForChannel = (
      ch: ResolvedAvatarChannel,
    ): { model: string; resolution: string } => {
      if (ch === 'heygen-direct') {
        return { model: heygenModel, resolution: heygenResolution };
      }
      return {
        model: req.model || 'heygen-avatar-6-turbo',
        resolution: req.resolution || '1080p',
      };
    };

    const makeCacheKey = (ch: ResolvedAvatarChannel): string => {
      const { model, resolution } = getModelResForChannel(ch);
      return buildCacheKey({
        portraitAsset: req.portraitAsset,
        audioSliceSha256,
        model,
        resolution,
        performancePrompt: req.performancePrompt || '',
        channel: ch,
      });
    };

    const primaryChannel = candidates[0];
    const primaryCacheKey = makeCacheKey(primaryChannel);
    const inFlightKey = `${isExplicit ? 'explicit' : 'auto'}:${primaryCacheKey}`;

    const primaryCached = findCachedClip(primaryCacheKey);
    if (primaryCached) {
      return {
        assetId: primaryCached.asset_id,
        cached: true,
        provider: primaryCached.provider,
        providerJobId: primaryCached.provider_job_id ?? null,
        channelUsed: primaryChannel,
        durationMs: primaryCached.duration_ms ?? durationMs,
        degraded: false,
        fallback: false,
        fallbackReason: null,
        fallbackCode: null,
      };
    }

    const inFlight = inFlightAvatarClips.get(inFlightKey);
    if (inFlight) {
      const result = await inFlight;
      return {
        ...result,
        cached: true,
      };
    }

    const workPromise = (async (): Promise<AvatarClipResult> => {
      let degradedFrom: ResolvedAvatarChannel | undefined;
      let degradedReason: string | undefined;
      let degradedCode: string | undefined;
      const withFallback = (
        result: Omit<AvatarClipResult, 'fallback' | 'fallbackReason' | 'fallbackCode'>,
      ): AvatarClipResult => {
        const fallen = Boolean(degradedFrom);
        return {
          ...result,
          degraded: fallen,
          degradedFrom: degradedFrom ?? null,
          degradedReason: degradedReason ?? null,
          fallback: fallen,
          fallbackReason: fallen ? degradedReason ?? null : null,
          fallbackCode: fallen ? degradedCode ?? null : null,
        };
      };
      for (const candidate of candidates) {
        const cacheKey = makeCacheKey(candidate);

        const cachedRow = findCachedClip(cacheKey);
        if (cachedRow) {
          return withFallback({
            assetId: cachedRow.asset_id,
            cached: true,
            provider: cachedRow.provider,
            providerJobId: cachedRow.provider_job_id ?? null,
            channelUsed: candidate,
            durationMs: cachedRow.duration_ms ?? durationMs,
          });
        }

        const assetId = `avt_${crypto.randomUUID().slice(0, 12)}`;
        const storageKey = `projects/${req.projectId}/avatars/${assetId}.mp4`;
        const outputPath = resolveStoragePath(storageKey);
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });

        let provider = 'local-ffmpeg-avatar';
        let providerJobId: string | null = null;

        try {
          if (candidate === 'heygen-direct') {
            const preflight = await getHeyGenPreflight({
              durationSec,
              model: heygenModel,
              resolution: heygenResolution,
            });
            if (preflight.blockers.length > 0) {
              throw new AvatarProviderError(
                422,
                'HEYGEN_PREFLIGHT_BLOCKED',
                preflight.blockers[0],
                'heygen-direct',
              );
            }
            const directRes = await generateHeyGenDirectAvatarClip({
              cacheKey,
              portraitPath,
              portraitMimeType: req.portraitAsset.mimeType,
              portraitName: req.portraitAsset.name,
              audioSlicePath: slicePath,
              durationSec,
              outputPath,
              model: heygenModel,
              resolution: heygenResolution,
              motionPrompt: req.performancePrompt,
              existingImageAssetId: req.heygenAssetId ?? undefined,
              onImageAssetIdResolved: req.onHeyGenAssetIdResolved,
              onProgress: req.onProgress,
            });
            provider = directRes.provider;
            providerJobId = directRes.providerJobId;
            await normalizeAvatarVideo(outputPath, req.fps || 30);
          } else if (candidate === 'fal-heygen') {
            if (!config.falKey) {
              throw new AvatarProviderError(
                400,
                'fal_unconfigured',
                'FAL_KEY is not configured for fal-heygen channel',
                'fal-heygen',
              );
            }
            const falRes = await tryFalHeyGenAvatar({
              portraitAsset: req.portraitAsset,
              slicePath,
              outputPath,
            });
            if (!falRes.ok) {
              throw new AvatarProviderError(
                502,
                'fal_heygen_failed',
                falRes.error || 'fal-heygen avatar generation failed',
                'fal-heygen',
              );
            }
            provider = 'heygen-avatar-6-turbo-fal';
            providerJobId = falRes.providerJobId ?? null;
            await normalizeAvatarVideo(outputPath, req.fps || 30);
          } else {
            req.onProgress?.({
              stage: 'local_render',
              clipProgress: 45,
              detail: '正在用本机生成静帧口播',
            });
            await generateLocalAvatarClip({
              portraitPath,
              isVideoPortrait: req.portraitAsset.mimeType.startsWith('video/'),
              durationMs,
              outputPath,
            });
            provider = 'local-ffmpeg-avatar';
          }
        } catch (err) {
          if (fs.existsSync(outputPath)) {
            fs.rmSync(outputPath, { force: true });
          }
          const blocked =
            err instanceof AvatarProviderError && err.code === 'HEYGEN_PREFLIGHT_BLOCKED';
          if (
            blocked ||
            isExplicit ||
            candidate === 'local-ffmpeg' ||
            req.allowLocalFallback === false
          ) {
            throw err;
          }
          const failure = providerFailureInput(err);
          degradedFrom = candidate;
          degradedReason = describeAvatarFallback(failure);
          degradedCode = failure.code;
          console.warn(
            `[avatar] channel=${candidate} failed in auto mode (${failure.message || err}), falling back. ${degradedReason}`,
          );
          continue;
        }

        let probe: Awaited<ReturnType<typeof probeMedia>>;
        try {
          probe = await probeMedia(outputPath);
        } catch (probeErr) {
          console.error('[avatar] Downloaded video probe failed:', probeErr);
          if (fs.existsSync(outputPath)) {
            try {
              fs.rmSync(outputPath, { force: true });
            } catch {
              // ignore
            }
          }
          throw new AvatarProviderError(
            502,
            'invalid_avatar_video',
            '上游返回的数字人视频文件无效或已损坏，请重试生成',
            candidate,
          );
        }
        const now = new Date().toISOString();

        db.prepare(
          `INSERT INTO assets (
            id, project_id, kind, name, mime_type, storage_key, sha256,
            size_bytes, width, height, duration_ms, fps, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
        ).run(
          assetId,
          req.projectId,
          'avatar',
          `口播片段_${req.startFrame}-${req.endFrame}.mp4`,
          'video/mp4',
          storageKey,
          probe.sha256,
          probe.sizeBytes,
          probe.width ?? 1080,
          probe.height ?? 1920,
          probe.durationMs ?? durationMs,
          probe.fps ?? 30,
          now,
        );

        db.prepare(
          `INSERT OR REPLACE INTO avatar_clip_cache (
            cache_key, project_id, asset_id, provider, provider_job_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(cacheKey, req.projectId, assetId, provider, providerJobId, now);

        return withFallback({
          assetId,
          cached: false,
          provider,
          providerJobId,
          channelUsed: candidate,
          durationMs: probe.durationMs ?? durationMs,
        });
      }

      throw new AvatarProviderError(
        500,
        'avatar_channel_exhausted',
        'All avatar generation channels failed',
        'local-ffmpeg',
      );
    })();

    inFlightAvatarClips.set(inFlightKey, workPromise);
    try {
      return await workPromise;
    } finally {
      if (inFlightAvatarClips.get(inFlightKey) === workPromise) {
        inFlightAvatarClips.delete(inFlightKey);
      }
    }
  } finally {
    if (fs.existsSync(slicePath)) {
      fs.rmSync(slicePath, { force: true });
    }
  }
}
