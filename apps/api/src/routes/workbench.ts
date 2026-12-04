import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { z } from 'zod';

const execFileAsync = promisify(execFile);
import {
  type AssetKind,
  type AssetRecord,
  type DraftRecord,
  type GeneratedAvatarClipInfo,
  type JobRecord,
  type Timeline,
  type TimelineCaption,
  assetKindMatchesMedia,
  canonicalMimeForFamily,
  declaredMimeMatchesKind,
  describeAvatarOutcome,
  heygenClipDurationSec,
  heygenDurationBlocker,
  kindMismatchMessage,
  mapClipProgressToOverall,
  tickProgressWithinStage,
  userFacingProviderMessage,
  validateTimelineWithAssets,
} from '@dh/shared';
import {
  config,
  isCompleteBreezeModelDir,
  refreshLocalBreezeConfig,
  saveCustomBreezePaths,
} from '../config.js';
import { db } from '../db.js';
import { FFMPEG_BIN, isMissingMediaToolError, probeMedia } from '../media.js';
import { getSystemMetrics, subscribeSystemMetrics } from '../metrics.js';
import {
  type EnvRepairAction,
  runEnvDoctorCheck,
  runEnvDoctorRepair,
} from '../env-doctor.js';
import { generateDraftTimeline } from '../providers/agent.js';
import {
  ensureAssetInProject,
  findAvatarProfileByPrimaryAsset,
  getAvatarProfile,
  getDefaultAvatarProfile,
  updateAvatarProfileHeyGenAssetId,
} from '../providers/avatar-profiles.js';
import {
  AvatarProviderError,
  getOrCreateAvatarClip,
} from '../providers/avatar.js';
import {
  getEffectiveHeyGenConfig,
  hasEffectiveHeyGenKey,
  HEYGEN_USAGE_SPEC,
  HeyGenApiError,
} from '../providers/heygen.js';
import { BreezeCloudApiError } from '../providers/breeze-cloud.js';
import {
  type BreezeDeployMirror,
  cancelBreezeLocalDeploy,
  getBreezeDeployPreflight,
  getBreezeDeployState,
  startBreezeLocalDeploy,
} from '../providers/breeze-deployer.js';
import {
  getBreezeStatus,
  startBreezeServer,
  stopBreezeServer,
  unloadBreezeVram,
} from '../providers/breeze-manager.js';
import { buildCaptionsFromText, generateNarrationAudio } from '../providers/tts.js';
import {
  createDownloadUrl,
  createUploadUrl,
  removeStorageObjectIfUnreferenced,
  resolveStoragePath,
} from '../storage.js';

export function mapAssetRow(row: Record<string, unknown>): AssetRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: row.kind as AssetKind,
    name: String(row.name),
    mimeType: String(row.mime_type),
    storageKey: String(row.storage_key),
    sha256: String(row.sha256 || ''),
    sizeBytes: Number(row.size_bytes || 0),
    width: row.width !== null ? Number(row.width) : null,
    height: row.height !== null ? Number(row.height) : null,
    durationMs: row.duration_ms !== null ? Number(row.duration_ms) : null,
    fps: row.fps !== null ? Number(row.fps) : null,
    status: row.status as AssetRecord['status'],
    createdAt: String(row.created_at),
  };
}

export function mapDraftRow(row: Record<string, unknown>): DraftRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    revision: Number(row.revision),
    templateId: String(row.template_id),
    templateVersion: String(row.template_version),
    narrationAssetId: row.narration_asset_id ? String(row.narration_asset_id) : null,
    timelineJson: String(row.timeline_json),
    status: row.status as DraftRecord['status'],
    createdAt: String(row.created_at),
  };
}

export function mapJobRow(row: Record<string, unknown>): JobRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    type: row.type as JobRecord['type'],
    status: row.status as JobRecord['status'],
    stage: row.stage ? String(row.stage) : null,
    progress: Number(row.progress || 0),
    draftRevision: row.draft_revision !== null ? Number(row.draft_revision) : null,
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    requestHash: row.request_hash ? String(row.request_hash) : null,
    payloadJson: row.payload_json ? String(row.payload_json) : null,
    resultJson: row.result_json ? String(row.result_json) : null,
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    attempt: Number(row.attempt || 0),
    maxAttempts: Number(row.max_attempts || 3),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function expireStalePendingAssets(projectId?: string): number {
  const timeoutMs = Number(process.env.PENDING_ASSET_TIMEOUT_MS || 15 * 60 * 1000);
  const safeMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15 * 60 * 1000;
  const cutoff = new Date(Date.now() - safeMs).toISOString();
  const info = projectId
    ? db
        .prepare(
          `UPDATE assets SET status = 'failed'
           WHERE status = 'pending' AND project_id = ? AND created_at < ?`,
        )
        .run(projectId, cutoff)
    : db
        .prepare(
          `UPDATE assets SET status = 'failed'
           WHERE status = 'pending' AND created_at < ?`,
        )
        .run(cutoff);
  return Number(info.changes || 0);
}

function projectExists(projectId: string): boolean {
  return Boolean(db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId));
}

function rejectMissingProject(res: express.Response, projectId: string): boolean {
  if (projectExists(projectId)) return false;
  res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: '项目不存在' });
  return true;
}

function firstReadyAsset(
  assetsById: Map<string, AssetRecord>,
  predicate: (asset: AssetRecord) => boolean,
): AssetRecord | undefined {
  return Array.from(assetsById.values()).find(
    (asset) => asset.status === 'ready' && predicate(asset),
  );
}

export function getProjectAssetsMap(projectId: string): Map<string, AssetRecord> {
  const rows = db
    .prepare('SELECT * FROM assets WHERE project_id = ?')
    .all(projectId) as Record<string, unknown>[];
  const map = new Map<string, AssetRecord>();
  for (const r of rows) {
    const asset = mapAssetRow(r);
    map.set(asset.id, asset);
  }
  return map;
}

export function resolveTimelineAssetUrls(
  timeline: Timeline,
  assetsById: Map<string, AssetRecord>,
): Record<string, { url: string; mimeType: string; kind: string }> {
  const ids = new Set<string>([timeline.narration.assetId]);
  if (timeline.music?.assetId) ids.add(timeline.music.assetId);
  for (const c of timeline.clips) ids.add(c.assetId);

  const result: Record<string, { url: string; mimeType: string; kind: string }> = {};
  for (const id of ids) {
    const asset = assetsById.get(id);
    if (asset && asset.status === 'ready') {
      result[id] = {
        url: createDownloadUrl(asset.storageKey, 3600),
        mimeType: asset.mimeType,
        kind: asset.kind,
      };
    }
  }
  return result;
}

export class WorkbenchRouteError extends Error {
  statusCode: number;
  details?: unknown;
  constructor(statusCode: number, message: string, details?: unknown) {
    super(message);
    this.name = 'WorkbenchRouteError';
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function insertDraftRevision(params: {
  projectId: string;
  timeline: Timeline;
  narrationAssetId: string;
  status: DraftRecord['status'];
  expectedBaseRevision?: number;
  job?: {
    id: string;
    type: 'draft' | 'avatar_clips';
    resultJson: string;
  };
}): { draftId: string; revision: number; createdAt: string } {
  const draftId = `drf_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    const maxRevRow = db
      .prepare('SELECT COALESCE(MAX(revision), 0) as maxRev FROM drafts WHERE project_id = ?')
      .get(params.projectId) as { maxRev: number };

    if (
      params.expectedBaseRevision !== undefined &&
      maxRevRow.maxRev !== params.expectedBaseRevision
    ) {
      db.exec('ROLLBACK');
      throw new WorkbenchRouteError(
        409,
        `草稿版本冲突：你基于的版本 ${params.expectedBaseRevision} 已过期（最新版本为 ${maxRevRow.maxRev}）。请重新加载最新草稿，或选择覆盖保存。`,
        { latestRevision: maxRevRow.maxRev },
      );
    }

    const revision = maxRevRow.maxRev + 1;
    db.prepare(
      `INSERT INTO drafts (
        id, project_id, revision, template_id, template_version,
        narration_asset_id, timeline_json, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      draftId,
      params.projectId,
      revision,
      params.timeline.templateId,
      params.timeline.templateVersion,
      params.narrationAssetId,
      JSON.stringify(params.timeline),
      params.status,
      now,
    );

    if (params.job) {
      db.prepare(
        `INSERT INTO jobs (
          id, project_id, type, status, stage, progress, draft_revision, result_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'succeeded', 'completed', 1, ?, ?, ?, ?)`,
      ).run(
        params.job.id,
        params.projectId,
        params.job.type,
        revision,
        params.job.resultJson,
        now,
        now,
      );
    }

    db.exec('COMMIT');
    return { draftId, revision, createdAt: now };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // already rolled back
    }
    throw err;
  }
}

export function submitRenderForDraft(params: {
  projectId: string;
  draftRevision: number;
  idempotencyKey?: string | null;
}): { jobId: string; job: JobRecord; deduplicated?: boolean } {
  const { projectId, draftRevision } = params;
  if (!Number.isInteger(draftRevision) || draftRevision <= 0) {
    throw new WorkbenchRouteError(400, 'Valid draftRevision is required');
  }

  const idempotencyKey = params.idempotencyKey || null;
  const requestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ projectId, draftRevision }))
    .digest('hex');

  if (idempotencyKey) {
    const existing = db
      .prepare(
        `SELECT * FROM jobs
         WHERE project_id = ? AND type = 'render' AND idempotency_key = ?`,
      )
      .get(projectId, idempotencyKey) as Record<string, unknown> | undefined;

    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new WorkbenchRouteError(
          409,
          'Idempotency-Key already used with different render parameters',
        );
      }
      return {
        jobId: String(existing.id),
        job: mapJobRow(existing),
        deduplicated: true,
      };
    }
  }

  const draftRow = db
    .prepare('SELECT * FROM drafts WHERE project_id = ? AND revision = ?')
    .get(projectId, draftRevision) as Record<string, unknown> | undefined;
  if (!draftRow) {
    throw new WorkbenchRouteError(404, `Draft revision ${draftRevision} not found`);
  }

  const timeline = JSON.parse(String(draftRow.timeline_json)) as Timeline;
  const assetsById = getProjectAssetsMap(projectId);
  const validation = validateTimelineWithAssets(timeline, assetsById);
  if (!validation.ok) {
    throw new WorkbenchRouteError(400, 'Draft media not ready', validation.errors);
  }

  const jobId = `rnd_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE drafts SET status = 'frozen' WHERE id = ?").run(String(draftRow.id));

    db.prepare(
      `INSERT INTO jobs (
        id, project_id, type, status, stage, progress, draft_revision,
        idempotency_key, request_hash, payload_json, attempt, max_attempts, created_at, updated_at
      ) VALUES (?, ?, 'render', 'queued', 'queued', 0, ?, ?, ?, ?, 0, 3, ?, ?)`,
    ).run(
      jobId,
      projectId,
      draftRevision,
      idempotencyKey,
      requestHash,
      JSON.stringify({
        templateId: timeline.templateId,
        templateVersion: timeline.templateVersion,
        timeline,
      }),
      now,
      now,
    );
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }

  const job = mapJobRow(
    db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown>,
  );
  return { jobId, job };
}

export const workbenchRouter: express.Router = express.Router();

interface NarrationProgressState {
  requestId: string;
  stage: string;
  progress: number;
  detail: string;
  logs: string[];
  status: 'running' | 'completed' | 'failed';
  startedAt: number;
  updatedAt: number;
}

const MAX_PROGRESS_ENTRIES = 200;
const PROGRESS_STALE_MS = 30 * 60 * 1000;
const MAX_METRICS_SSE_CLIENTS = 20;
let activeMetricsSseClients = 0;

function pruneProgressMap<T extends { updatedAt: number }>(map: Map<string, T>): void {
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (now - v.updatedAt > PROGRESS_STALE_MS) {
      map.delete(k);
    }
  }
  if (map.size > MAX_PROGRESS_ENTRIES) {
    const oldest = [...map.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    const excess = oldest.length - MAX_PROGRESS_ENTRIES;
    for (let i = 0; i < excess; i++) {
      map.delete(oldest[i][0]);
    }
  }
}

const narrationProgressMap = new Map<string, NarrationProgressState>();

function updateNarrationProgress(
  requestId: string | undefined,
  stage: string,
  progress: number,
  detail: string,
  status: 'running' | 'completed' | 'failed' = 'running',
): void {
  if (!requestId) return;
  pruneProgressMap(narrationProgressMap);
  const now = Date.now();
  const prev = narrationProgressMap.get(requestId);
  const logs = prev ? [...prev.logs] : [];
  const lastLog = logs[logs.length - 1];
  if (lastLog !== detail) {
    logs.push(detail);
    if (logs.length > 16) logs.shift();
  }
  narrationProgressMap.set(requestId, {
    requestId,
    stage,
    progress,
    detail,
    logs,
    status,
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
  });
  if (status !== 'running') {
    const t = setTimeout(() => {
      narrationProgressMap.delete(requestId);
    }, 60_000);
    t.unref?.();
  }
}

interface AvatarClipsProgressState {
  requestId: string;
  stage: string;
  progress: number;
  detail: string;
  totalClips: number;
  completedClips: number;
  currentClipIndex: number;
  currentClipDurationSec: number;
  totalAvatarDurationSec: number;
  billedSeconds: number;
  channel?: string;
  logs: string[];
  status: 'running' | 'completed' | 'failed' | 'degraded';
  startedAt: number;
  updatedAt: number;
}

const avatarClipsProgressMap = new Map<string, AvatarClipsProgressState>();

function updateAvatarClipsProgress(
  requestId: string | undefined,
  patch: Partial<AvatarClipsProgressState> & {
    stage: string;
    progress: number;
    detail: string;
    status?: 'running' | 'completed' | 'failed' | 'degraded';
  },
): void {
  if (!requestId) return;
  pruneProgressMap(avatarClipsProgressMap);
  const now = Date.now();
  const prev = avatarClipsProgressMap.get(requestId);
  const logs = prev ? [...prev.logs] : [];
  if (logs[logs.length - 1] !== patch.detail) {
    logs.push(patch.detail);
    if (logs.length > 20) logs.shift();
  }
  const nextStatus = patch.status ?? prev?.status ?? 'running';
  avatarClipsProgressMap.set(requestId, {
    requestId,
    stage: patch.stage,
    progress: Math.max(0, Math.min(100, Math.round(patch.progress))),
    detail: patch.detail,
    totalClips: patch.totalClips ?? prev?.totalClips ?? 0,
    completedClips: patch.completedClips ?? prev?.completedClips ?? 0,
    currentClipIndex: patch.currentClipIndex ?? prev?.currentClipIndex ?? 0,
    currentClipDurationSec:
      patch.currentClipDurationSec ?? prev?.currentClipDurationSec ?? 0,
    totalAvatarDurationSec:
      patch.totalAvatarDurationSec ?? prev?.totalAvatarDurationSec ?? 0,
    billedSeconds: patch.billedSeconds ?? prev?.billedSeconds ?? 0,
    channel: patch.channel ?? prev?.channel,
    logs,
    status: nextStatus,
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
  });
  if (nextStatus !== 'running') {
    const t = setTimeout(() => {
      avatarClipsProgressMap.delete(requestId);
    }, 120_000);
    t.unref?.();
  }
}

workbenchRouter.get('/system/metrics', async (_req, res) => {
  res.json(await getSystemMetrics());
});

workbenchRouter.get('/system/env-check', async (_req, res) => {
  const report = await runEnvDoctorCheck();
  res.json(report);
});

const envRepairBodySchema = z.object({
  action: z
    .enum(['all', 'runtime-dirs', 'secrets', 'ffmpeg', 'chromium', 'python-dsp'])
    .default('all'),
});

workbenchRouter.post('/system/env-repair', async (req, res) => {
  const parsed = envRepairBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      code: 'INVALID_REPAIR_ACTION',
      error: 'Invalid repair action',
      details: parsed.error.flatten(),
    });
    return;
  }
  const result = await runEnvDoctorRepair(parsed.data.action as EnvRepairAction);
  res.json(result);
});

workbenchRouter.get('/system/metrics/stream', (req, res) => {
  if (activeMetricsSseClients >= MAX_METRICS_SSE_CLIENTS) {
    res.status(429).json({ error: 'Too many concurrent metrics SSE clients' });
    return;
  }
  activeMetricsSseClients += 1;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const unsubscribe = subscribeSystemMetrics((metrics) => {
    res.write(`data: ${JSON.stringify(metrics)}\n\n`);
  });

  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 15_000);

  let closed = false;
  req.on('close', () => {
    if (closed) return;
    closed = true;
    activeMetricsSseClients = Math.max(0, activeMetricsSseClients - 1);
    clearInterval(keepAlive);
    unsubscribe();
    res.end();
  });
});

workbenchRouter.get('/narrations/progress/:requestId', (req, res) => {
  const state = narrationProgressMap.get(req.params.requestId);
  if (!state) {
    res.status(404).json({ error: 'Progress not found' });
    return;
  }
  res.json(state);
});

workbenchRouter.get('/avatar-clips/progress/:requestId', (req, res) => {
  const state = avatarClipsProgressMap.get(req.params.requestId);
  if (!state) {
    res.status(404).json({ error: 'Avatar clip progress not found' });
    return;
  }
  res.json(state);
});

workbenchRouter.get('/breeze/status', async (_req, res) => {
  res.json(await getBreezeStatus());
});

workbenchRouter.post('/breeze/rescan', async (_req, res) => {
  refreshLocalBreezeConfig();
  res.json(await getBreezeStatus());
});

const breezeLocalPathsSchema = z.object({
  breezeModelDir: z.string().trim().max(500).optional(),
  breezeDir: z.string().trim().max(500).optional(),
  breezePython: z.string().trim().max(500).optional(),
});

workbenchRouter.put('/breeze/local-paths', async (req, res) => {
  const parsed = breezeLocalPathsSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: '无效的本地路径参数' });
    return;
  }
  const { breezeModelDir, breezeDir, breezePython } = parsed.data;
  if (breezeModelDir && !isCompleteBreezeModelDir(breezeModelDir)) {
    res.status(400).json({
      code: 'INVALID_BREEZE_MODEL_DIR',
      error:
        '所选目录未检测到完整的 Breeze-TTS-2 模型权重（需要 config.json 及完整 .safetensors / .bin 分片）。',
    });
    return;
  }
  saveCustomBreezePaths({ breezeModelDir, breezeDir, breezePython });
  res.json(await getBreezeStatus());
});

workbenchRouter.post('/breeze/start', async (_req, res) => {
  try {
    const status = await startBreezeServer(true);
    res.json(status);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

workbenchRouter.post('/breeze/unload', async (_req, res) => {
  try {
    res.json(await unloadBreezeVram());
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

workbenchRouter.post('/breeze/stop', async (_req, res) => {
  res.json(await stopBreezeServer());
});

workbenchRouter.get('/breeze/deploy/preflight', async (_req, res) => {
  try {
    res.json(await getBreezeDeployPreflight());
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

workbenchRouter.get('/breeze/deploy/status', (_req, res) => {
  res.json(getBreezeDeployState());
});

workbenchRouter.post('/breeze/deploy', (req, res) => {
  const mirrorRaw = String(req.body?.mirror || 'auto');
  const mirror: BreezeDeployMirror =
    mirrorRaw === 'hf-mirror' || mirrorRaw === 'official' ? mirrorRaw : 'auto';
  const forceVerifyModel = Boolean(req.body?.forceVerifyModel);
  const state = startBreezeLocalDeploy({ mirror, forceVerifyModel });
  res.status(202).json(state);
});

workbenchRouter.post('/breeze/deploy/cancel', (_req, res) => {
  res.json(cancelBreezeLocalDeploy());
});

workbenchRouter.get('/projects', (_req, res) => {
  const rows = db
    .prepare('SELECT id, name, created_at as createdAt FROM projects ORDER BY created_at DESC')
    .all();
  res.json({ projects: rows });
});

const createProjectSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '项目名称不能为空')
    .max(120, '项目名称不能超过 120 个字符'),
});

const ASSET_KIND_VALUES = [
  'portrait',
  'avatar',
  'broll',
  'image',
  'audio',
  'music',
  'narration',
] as const;

const createAssetSchema = z.object({
  kind: z.enum(ASSET_KIND_VALUES).default('broll'),
  name: z.string().trim().min(1).max(255).default('asset.bin'),
  mimeType: z.string().trim().min(1).max(120).default('application/octet-stream'),
});

const ALLOWED_ASSET_EXTS = new Set([
  '.mp4',
  '.webm',
  '.mov',
  '.mkv',
  '.wav',
  '.mp3',
  '.m4a',
  '.ogg',
  '.flac',
  '.aac',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bin',
]);

workbenchRouter.post('/projects', (req, res) => {
  const parsed = createProjectSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      code: 'INVALID_PROJECT_NAME',
      error: parsed.error.issues[0]?.message || 'Invalid project name',
      details: parsed.error.flatten(),
    });
    return;
  }
  const name = parsed.data.name;
  const id = `proj_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(
    id,
    name,
    now,
  );
  res.status(201).json({ project: { id, name, createdAt: now } });
});

workbenchRouter.get('/video-projects/:projectId/assets', (req, res) => {
  if (rejectMissingProject(res, req.params.projectId)) return;
  expireStalePendingAssets(req.params.projectId);
  const rows = db
    .prepare('SELECT * FROM assets WHERE project_id = ? ORDER BY created_at DESC')
    .all(req.params.projectId) as Record<string, unknown>[];
  const assets = rows.map((r) => {
    const a = mapAssetRow(r);
    return {
      ...a,
      previewUrl: a.status === 'ready' ? createDownloadUrl(a.storageKey, 3600) : null,
    };
  });
  res.json({ assets });
});

workbenchRouter.post('/video-projects/:projectId/assets', (req, res) => {
  const { projectId } = req.params;
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  const parsedAsset = createAssetSchema.safeParse(req.body ?? {});
  if (!parsedAsset.success) {
    res.status(400).json({
      code: 'INVALID_ASSET_PAYLOAD',
      error: parsedAsset.error.issues[0]?.message || 'Invalid asset payload',
      details: parsedAsset.error.flatten(),
    });
    return;
  }

  const kind = parsedAsset.data.kind as AssetKind;
  const name = parsedAsset.data.name;
  const mimeType = parsedAsset.data.mimeType;
  if (!declaredMimeMatchesKind(kind, mimeType)) {
    res.status(400).json({
      code: 'ASSET_KIND_MISMATCH',
      error: `所选上传类型与文件类型不一致（${mimeType}）。请把类型改成和文件相符后再上传。`,
    });
    return;
  }
  const rawExt = path.extname(name).toLowerCase();
  const ext = ALLOWED_ASSET_EXTS.has(rawExt) ? rawExt : '.bin';
  const assetId = `ast_${crypto.randomUUID().slice(0, 12)}`;
  const storageKey = `projects/${projectId}/assets/${assetId}${ext}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO assets (
      id, project_id, kind, name, mime_type, storage_key, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(assetId, projectId, kind, name, mimeType, storageKey, now);

  res.status(201).json({
    assetId,
    storageKey,
    uploadUrl: createUploadUrl(storageKey, 900),
  });
});

workbenchRouter.delete('/video-projects/:projectId/assets/:assetId', (req, res) => {
  const { projectId, assetId } = req.params;
  const row = db
    .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
    .get(assetId, projectId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Asset not found' });
    return;
  }

  const references: Array<{ type: string; id: string; name: string }> = [];

  const profileRows = db
    .prepare(
      `SELECT id, name, primary_image_asset_id, voice_asset_id, look_asset_ids_json
       FROM avatar_profiles`,
    )
    .all() as Array<{
    id: string;
    name: string;
    primary_image_asset_id: string;
    voice_asset_id: string | null;
    look_asset_ids_json: string;
  }>;
  for (const p of profileRows) {
    let looks: string[] = [];
    try {
      const parsed = JSON.parse(p.look_asset_ids_json || '[]');
      if (Array.isArray(parsed)) looks = parsed.map(String);
    } catch {
      looks = [];
    }
    if (
      p.primary_image_asset_id === assetId ||
      p.voice_asset_id === assetId ||
      looks.includes(assetId)
    ) {
      references.push({ type: 'avatar_profile', id: p.id, name: p.name });
    }
  }

  const savedVoiceRows = db
    .prepare(
      `SELECT id, name FROM saved_voices
       WHERE ref_asset_id = ? OR audition_asset_id = ?`,
    )
    .all(assetId, assetId) as Array<{ id: string; name: string }>;
  for (const v of savedVoiceRows) {
    references.push({ type: 'saved_voice', id: v.id, name: v.name });
  }

  const allDrafts = db
    .prepare(
      `SELECT id, project_id, revision, narration_asset_id, timeline_json
       FROM drafts
       ORDER BY revision DESC`,
    )
    .all() as Array<{
    id: string;
    project_id: string;
    revision: number;
    narration_asset_id: string | null;
    timeline_json: string;
  }>;
  for (const draftRow of allDrafts) {
    let referenced = draftRow.narration_asset_id === assetId;
    if (!referenced) {
      try {
        const timeline = JSON.parse(draftRow.timeline_json) as {
          narration?: { assetId?: string };
          music?: { assetId?: string };
          clips?: Array<{ assetId?: string }>;
        };
        const ids = new Set<string>();
        if (timeline.narration?.assetId) ids.add(timeline.narration.assetId);
        if (timeline.music?.assetId) ids.add(timeline.music.assetId);
        for (const clip of timeline.clips || []) {
          if (clip.assetId) ids.add(clip.assetId);
        }
        referenced = ids.has(assetId);
      } catch {
        referenced = draftRow.timeline_json.includes(assetId);
      }
    }
    if (referenced) {
      references.push({
        type: 'draft',
        id: draftRow.id,
        name: `草稿 v${draftRow.revision}`,
      });
      break;
    }
  }

  const clipCache = db
    .prepare('SELECT cache_key FROM avatar_clip_cache WHERE asset_id = ? LIMIT 1')
    .get(assetId) as { cache_key: string } | undefined;
  if (clipCache) {
    references.push({
      type: 'avatar_clip',
      id: clipCache.cache_key,
      name: '已生成的数字人片段',
    });
  }

  const activeJobs = db
    .prepare(
      `SELECT id, type, payload_json FROM jobs
       WHERE project_id = ? AND status IN ('queued', 'running')`,
    )
    .all(projectId) as Array<{ id: string; type: string; payload_json: string | null }>;
  for (const j of activeJobs) {
    if (j.payload_json && j.payload_json.includes(`"${assetId}"`)) {
      references.push({ type: 'job', id: j.id, name: `进行中任务 ${j.id}` });
    }
  }

  if (references.length > 0) {
    const first = references[0];
    const labelMap: Record<string, string> = {
      avatar_profile: '数字人形象',
      saved_voice: '已保存音色',
      draft: '当前草稿时间轴',
      job: '进行中渲染任务',
      avatar_clip: '数字人片段缓存',
    };
    res.status(409).json({
      code: 'ASSET_IN_USE',
      error: `素材正被${labelMap[first.type] || first.type}「${first.name}」等 ${references.length} 处引用，请先解除引用后再删除。`,
      details: { references },
    });
    return;
  }

  const asset = mapAssetRow(row);
  db.prepare('DELETE FROM avatar_clip_cache WHERE asset_id = ?').run(assetId);
  db.prepare('DELETE FROM assets WHERE id = ? AND project_id = ?').run(assetId, projectId);
  removeStorageObjectIfUnreferenced(asset.storageKey);

  res.json({ deleted: true, assetId });
});

workbenchRouter.post('/video-projects/:projectId/assets/:assetId/complete', async (req, res) => {
  const { projectId, assetId } = req.params;
  const row = db
    .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
    .get(assetId, projectId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Asset not found' });
    return;
  }

  const asset = mapAssetRow(row);
  const absPath = resolveStoragePath(asset.storageKey);
  if (!fs.existsSync(absPath)) {
    res.status(400).json({ error: 'Uploaded object not found in storage' });
    return;
  }

  try {
    const probe = await probeMedia(absPath);
    const detectedMime = canonicalMimeForFamily(probe.mediaFamily, asset.mimeType);
    if (!assetKindMatchesMedia(asset.kind, probe.mediaFamily)) {
      db.prepare(
        `UPDATE assets SET
          mime_type = ?, sha256 = ?, size_bytes = ?, width = ?, height = ?,
          duration_ms = ?, fps = ?, status = 'failed'
         WHERE id = ?`,
      ).run(
        detectedMime,
        probe.sha256,
        probe.sizeBytes,
        probe.width,
        probe.height,
        probe.durationMs,
        probe.fps,
        assetId,
      );
      res.status(400).json({
        code: 'ASSET_KIND_MISMATCH',
        error: kindMismatchMessage(asset.kind, probe.mediaFamily),
      });
      return;
    }
    db.prepare(
      `UPDATE assets SET
        mime_type = ?, sha256 = ?, size_bytes = ?, width = ?, height = ?,
        duration_ms = ?, fps = ?, status = 'ready'
       WHERE id = ?`,
    ).run(
      detectedMime,
      probe.sha256,
      probe.sizeBytes,
      probe.width,
      probe.height,
      probe.durationMs,
      probe.fps,
      assetId,
    );

    const updated = mapAssetRow(
      db.prepare('SELECT * FROM assets WHERE id = ?').get(assetId) as Record<string, unknown>,
    );
    res.json({
      asset: {
        ...updated,
        previewUrl: createDownloadUrl(updated.storageKey, 3600),
      },
    });
  } catch (err) {
    console.error('[workbench/assets/complete] Media probe failed:', err);
    if (isMissingMediaToolError(err)) {
      db.prepare("UPDATE assets SET status = 'pending' WHERE id = ?").run(assetId);
      res.status(503).json({
        code: 'FFMPEG_MISSING',
        error:
          '服务器未安装 FFmpeg/FFprobe，素材已保留为待处理，安装后可重新完成入库。请打开「环境体检」安装修复。',
      });
      return;
    }
    db.prepare("UPDATE assets SET status = 'failed' WHERE id = ?").run(assetId);
    removeStorageObjectIfUnreferenced(asset.storageKey, assetId);
    res.status(400).json({
      code: 'MEDIA_PROBE_FAILED',
      error: '媒体文件解析失败，请确认文件完整且格式受支持',
    });
  }
});

workbenchRouter.post('/video-projects/:projectId/assets/:assetId/upload-url', (req, res) => {
  if (rejectMissingProject(res, req.params.projectId)) return;
  const row = db
    .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
    .get(req.params.assetId, req.params.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: '找不到素材' });
    return;
  }
  const asset = mapAssetRow(row);
  if (asset.status === 'ready') {
    res.status(409).json({ error: '素材已入库，不能重新申请上传地址' });
    return;
  }
  db.prepare(`UPDATE assets SET status = 'pending' WHERE id = ?`).run(asset.id);
  res.json({
    assetId: asset.id,
    storageKey: asset.storageKey,
    uploadUrl: createUploadUrl(asset.storageKey, 900),
  });
});

workbenchRouter.post('/video-projects/:projectId/assets/:assetId/fail', (req, res) => {
  if (rejectMissingProject(res, req.params.projectId)) return;
  const row = db
    .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
    .get(req.params.assetId, req.params.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: '找不到素材' });
    return;
  }
  const asset = mapAssetRow(row);
  if (asset.status === 'ready') {
    res.status(409).json({ error: '已入库素材不能标记为失败，如需移除请删除' });
    return;
  }
  db.prepare(`UPDATE assets SET status = 'failed' WHERE id = ?`).run(asset.id);
  res.json({ assetId: asset.id, status: 'failed' });
});

workbenchRouter.post('/video-projects/:projectId/narrations', async (req, res) => {
  const { projectId } = req.params;
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  const text = String(req.body?.text || '').trim();
  const voice = req.body?.voice ? String(req.body.voice) : undefined;
  const cloudVoiceId = req.body?.cloudVoiceId ? String(req.body.cloudVoiceId) : undefined;
  const cloudModelId = req.body?.cloudModelId as
    | 'breeze-tts-2'
    | 'breeze-tts-2-multilingual'
    | undefined;
  const languageCode = req.body?.languageCode ? String(req.body.languageCode) : undefined;
  const volume = typeof req.body?.volume === 'number' ? req.body.volume : undefined;
  const useSpeakerBoost =
    typeof req.body?.useSpeakerBoost === 'boolean' ? req.body.useSpeakerBoost : undefined;
  const withTimestamps =
    typeof req.body?.withTimestamps === 'boolean' ? req.body.withTimestamps : undefined;
  const audioAssetId = req.body?.audioAssetId ? String(req.body.audioAssetId) : undefined;
  const allowedEngines = new Set(['breeze-local', 'breeze-api', 'edge-tts', 'windows-sapi']);
  if (
    req.body?.engine !== undefined &&
    req.body?.engine !== null &&
    String(req.body.engine).trim() !== '' &&
    !allowedEngines.has(String(req.body.engine))
  ) {
    res.status(400).json({
      code: 'INVALID_ENGINE',
      error: '不支持的语音引擎。可选值：breeze-local、breeze-api、edge-tts、windows-sapi',
    });
    return;
  }
  const engine = req.body?.engine as
    | 'breeze-local'
    | 'breeze-api'
    | 'edge-tts'
    | 'windows-sapi'
    | undefined;
  const mode = req.body?.mode as 'design' | 'clone' | 'direction' | undefined;
  const instruction = req.body?.instruction
    ? String(req.body.instruction)
    : undefined;
  const refAudioAssetId = req.body?.refAudioAssetId
    ? String(req.body.refAudioAssetId)
    : undefined;
  const refText = req.body?.refText ? String(req.body.refText) : undefined;
  const cfgScale =
    typeof req.body?.cfgScale === 'number' ? req.body.cfgScale : undefined;
  const temperature =
    typeof req.body?.temperature === 'number' ? req.body.temperature : undefined;
  const depthTemperature =
    typeof req.body?.depthTemperature === 'number'
      ? req.body.depthTemperature
      : undefined;
  const topK = typeof req.body?.topK === 'number' ? req.body.topK : undefined;
  const topP = typeof req.body?.topP === 'number' ? req.body.topP : undefined;
  const repetitionPenalty =
    typeof req.body?.repetitionPenalty === 'number'
      ? req.body.repetitionPenalty
      : undefined;
  const doSample =
    typeof req.body?.doSample === 'boolean' ? req.body.doSample : undefined;
  const maxNewTokens =
    typeof req.body?.maxNewTokens === 'number' ? req.body.maxNewTokens : undefined;
  const seed = typeof req.body?.seed === 'number' ? req.body.seed : undefined;
  const speed = typeof req.body?.speed === 'number' ? req.body.speed : undefined;
  const pacePreset = req.body?.pacePreset as
    | 'very-slow'
    | 'slow'
    | 'normal'
    | 'fast'
    | 'very-fast'
    | undefined;
  const paragraphPauseMs =
    typeof req.body?.paragraphPauseMs === 'number'
      ? req.body.paragraphPauseMs
      : undefined;
  const normalizeLoudness =
    typeof req.body?.normalizeLoudness === 'boolean'
      ? req.body.normalizeLoudness
      : undefined;
  const requestId = req.body?.requestId ? String(req.body.requestId) : undefined;

  if (!text && !audioAssetId) {
    res.status(400).json({ error: 'Provide either text or audioAssetId' });
    return;
  }

  const jobId = `job_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  updateNarrationProgress(
    requestId,
    'init',
    6,
    audioAssetId
      ? 'ALIGN_RECORDING :: Locating uploaded vocal track'
      : `DISPATCH_TTS :: Initializing ${engine || 'breeze-api'} synthesis pipeline`,
  );

  try {
    let narrationAssetId: string;
    let captions: TimelineCaption[];
    let provider = 'uploaded-recording';
    let inferenceMs: number | undefined;

    if (audioAssetId) {
      const row = db
        .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
        .get(audioAssetId, projectId) as Record<string, unknown> | undefined;
      if (!row) {
        res.status(404).json({ error: 'Audio asset not found' });
        return;
      }
      const audioAsset = mapAssetRow(row);
      if (audioAsset.status !== 'ready' || !audioAsset.mimeType.startsWith('audio/')) {
        res.status(400).json({
          code: 'INVALID_AUDIO_ASSET',
          error: '所选素材不是已就绪的有效音频文件，请重新选择或上传音频',
        });
        return;
      }
      narrationAssetId = audioAsset.id;
      const durationMs = audioAsset.durationMs ?? 10000;
      updateNarrationProgress(
        requestId,
        'aligning',
        85,
        `ALIGN_TIMECODE :: Mapping transcript across ${(durationMs / 1000).toFixed(2)}s audio`,
      );
      captions = text ? buildCaptionsFromText(text, durationMs, 30) : [];
      updateNarrationProgress(requestId, 'completed', 100, 'RECORDING_ALIGNED :: Captions ready', 'completed');
    } else {
      let refAudioPath: string | undefined;
      if (refAudioAssetId) {
        const refRow = db
          .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
          .get(refAudioAssetId, projectId) as Record<string, unknown> | undefined;
        if (!refRow) {
          res.status(404).json({ error: 'Reference audio asset not found' });
          return;
        }
        refAudioPath = resolveStoragePath(mapAssetRow(refRow).storageKey);
      }

      const synth = await generateNarrationAudio({
        projectId,
        text,
        voice,
        cloudVoiceId,
        cloudModelId,
        languageCode,
        volume,
        useSpeakerBoost,
        withTimestamps,
        engine,
        mode,
        instruction,
        refAudioPath,
        refText,
        cfgScale,
        temperature,
        depthTemperature,
        topK,
        topP,
        repetitionPenalty,
        doSample,
        maxNewTokens,
        seed,
        speed,
        pacePreset,
        paragraphPauseMs,
        normalizeLoudness,
        onProgress: (stage, progress, detail) => {
          updateNarrationProgress(
            requestId,
            stage,
            progress,
            detail,
            stage === 'completed' ? 'completed' : 'running',
          );
        },
      });
      provider = synth.provider;
      inferenceMs = synth.inferenceMs;
      captions = synth.captions;
      narrationAssetId = `ast_${crypto.randomUUID().slice(0, 12)}`;

      db.prepare(
        `INSERT INTO assets (
          id, project_id, kind, name, mime_type, storage_key, sha256,
          size_bytes, duration_ms, status, created_at
        ) VALUES (?, ?, 'narration', ?, 'audio/wav', ?, ?, ?, ?, 'ready', ?)`,
      ).run(
        narrationAssetId,
        projectId,
        `旁白_${narrationAssetId.slice(-4)}.wav`,
        synth.storageKey,
        synth.probe.sha256,
        synth.probe.sizeBytes,
        synth.probe.durationMs ?? 5000,
        now,
      );
    }

    const assetRow = db
      .prepare('SELECT * FROM assets WHERE id = ?')
      .get(narrationAssetId) as Record<string, unknown>;
    const narrationAsset = mapAssetRow(assetRow);
    const resultObj = {
      narrationAssetId,
      provider,
      inferenceMs,
      durationMs: narrationAsset.durationMs,
      audioUrl: createDownloadUrl(narrationAsset.storageKey, 3600),
      captions,
    };

    db.prepare(
      `INSERT INTO jobs (
        id, project_id, type, status, stage, progress, result_json, created_at, updated_at
      ) VALUES (?, ?, 'narration', 'succeeded', 'completed', 1, ?, ?, ?)`,
    ).run(jobId, projectId, JSON.stringify(resultObj), now, now);

    res.status(201).json({
      jobId,
      job: mapJobRow(db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown>),
      ...resultObj,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    updateNarrationProgress(requestId, 'failed', 100, `ERR_ABORT :: ${msg}`, 'failed');
    if (err instanceof BreezeCloudApiError) {
      res.status(err.statusCode).json({
        error: err.message,
        errorCode: err.code,
        ...(err.requestId ? { requestId: err.requestId } : {}),
        ...(err.retryAfterSec !== undefined
          ? { details: { retryAfterSec: err.retryAfterSec } }
          : {}),
      });
      return;
    }
    res.status(500).json({
      error: msg,
    });
  }
});

workbenchRouter.post('/video-projects/:projectId/drafts', async (req, res) => {
  const { projectId } = req.params;
  if (rejectMissingProject(res, projectId)) return;
  expireStalePendingAssets(projectId);
  let assetsById = getProjectAssetsMap(projectId);

  let narrationAssetId = req.body?.narrationAssetId
    ? String(req.body.narrationAssetId)
    : undefined;
  let captions: TimelineCaption[] | undefined = Array.isArray(req.body?.captions)
    ? req.body.captions
    : undefined;

  if (req.body?.narrationJobId) {
    const jobRow = db
      .prepare('SELECT * FROM jobs WHERE id = ? AND project_id = ?')
      .get(String(req.body.narrationJobId), projectId) as Record<string, unknown> | undefined;
    if (jobRow?.result_json) {
      const parsed = JSON.parse(String(jobRow.result_json)) as {
        narrationAssetId?: string;
        captions?: TimelineCaption[];
      };
      narrationAssetId = narrationAssetId || parsed.narrationAssetId;
      captions = captions || parsed.captions;
    }
  }

  const narrationCandidate = narrationAssetId ? assetsById.get(narrationAssetId) : undefined;
  const narrationAsset =
    narrationCandidate && narrationCandidate.status === 'ready'
      ? narrationCandidate
      : firstReadyAsset(
          assetsById,
          (a) => a.kind === 'narration' || a.kind === 'audio',
        );
  if (!narrationAsset) {
    res.status(400).json({ error: '没有就绪的口播或音频素材' });
    return;
  }

  const requestedProfileId = req.body?.avatarProfileId
    ? String(req.body.avatarProfileId)
    : undefined;
  const selectedProfile = requestedProfileId
    ? getAvatarProfile(requestedProfileId)
    : getDefaultAvatarProfile(projectId);
  const explicitPortraitId = req.body?.portraitAssetId
    ? String(req.body.portraitAssetId)
    : undefined;
  let portraitAssetId = explicitPortraitId || selectedProfile?.primaryImageAssetId;
  let portraitAsset = portraitAssetId ? assetsById.get(portraitAssetId) : undefined;
  if (!portraitAsset || portraitAsset.status !== 'ready') {
    const importId = selectedProfile?.primaryImageAssetId || explicitPortraitId;
    if (importId) {
      try {
        const localId = ensureAssetInProject(projectId, importId);
        assetsById = getProjectAssetsMap(projectId);
        portraitAsset = assetsById.get(localId);
        portraitAssetId = localId;
      } catch {
        portraitAsset = undefined;
      }
    }
  }
  if (!portraitAsset || portraitAsset.status !== 'ready') {
    portraitAsset =
      firstReadyAsset(assetsById, (a) => a.kind === 'portrait' || a.kind === 'avatar') ||
      firstReadyAsset(assetsById, (a) => a.kind === 'image');
  }

  if (!portraitAsset || portraitAsset.status !== 'ready') {
    res.status(400).json({ error: '没有就绪的形象或人像素材' });
    return;
  }

  const layoutMode =
    req.body?.layoutMode === 'full-avatar'
      ? 'full-avatar'
      : req.body?.layoutMode === 'with-broll'
        ? 'with-broll'
        : undefined;
  const hasExplicitBrollList = Array.isArray(req.body?.brollAssetIds);
  const requestedBrolls: string[] = hasExplicitBrollList
    ? req.body.brollAssetIds.map(String)
    : [];
  const brollAssets =
    layoutMode === 'full-avatar'
      ? []
      : hasExplicitBrollList
        ? requestedBrolls
            .map((id) => assetsById.get(id))
            .filter((a): a is AssetRecord => Boolean(a && a.status === 'ready'))
        : Array.from(assetsById.values()).filter(
            (a) =>
              a.status === 'ready' &&
              a.id !== portraitAsset.id &&
              (a.kind === 'broll' || a.kind === 'image'),
          );

  const musicAssetId = req.body?.musicAssetId ? String(req.body.musicAssetId) : undefined;
  const musicAsset = musicAssetId
    ? assetsById.get(musicAssetId)
    : Array.from(assetsById.values()).find(
        (a) => a.status === 'ready' && a.kind === 'music',
      );

  const effectiveCaptions = captions && captions.length > 0 ? captions : [];

  const { timeline, engine } = await generateDraftTimeline({
    narrationAsset,
    portraitAsset,
    brollAssets,
    musicAsset,
    captions: effectiveCaptions,
    assetsById,
  });

  const validation = validateTimelineWithAssets(timeline, assetsById);
  if (!validation.ok || !validation.timeline) {
    res.status(400).json({ error: 'Draft validation failed', details: validation.errors });
    return;
  }

  const jobId = `job_${crypto.randomUUID().slice(0, 12)}`;
  const { draftId, revision } = insertDraftRevision({
    projectId,
    timeline: validation.timeline,
    narrationAssetId: narrationAsset.id,
    status: 'draft',
  });

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO jobs (
      id, project_id, type, status, stage, progress, draft_revision, result_json, created_at, updated_at
    ) VALUES (?, ?, 'draft', 'succeeded', 'completed', 1, ?, ?, ?, ?)`,
  ).run(
    jobId,
    projectId,
    revision,
    JSON.stringify({ draftId, revision, engine }),
    now,
    now,
  );

  const draft = mapDraftRow(
    db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId) as Record<string, unknown>,
  );

  res.status(201).json({
    jobId,
    engine,
    draft,
    timeline: validation.timeline,
    assetUrls: resolveTimelineAssetUrls(validation.timeline, assetsById),
  });
});

workbenchRouter.get('/video-projects/:projectId/drafts', (req, res) => {
  if (rejectMissingProject(res, req.params.projectId)) return;
  const rows = db
    .prepare('SELECT * FROM drafts WHERE project_id = ? ORDER BY revision DESC')
    .all(req.params.projectId) as Record<string, unknown>[];
  res.json({ drafts: rows.map(mapDraftRow) });
});

workbenchRouter.get('/video-projects/:projectId/drafts/latest', (req, res) => {
  const { projectId } = req.params;
  if (rejectMissingProject(res, projectId)) return;
  const row = db
    .prepare(
      'SELECT * FROM drafts WHERE project_id = ? ORDER BY revision DESC LIMIT 1',
    )
    .get(projectId) as Record<string, unknown> | undefined;

  if (!row) {
    res.json({ draft: null, timeline: null, assetUrls: {} });
    return;
  }

  const draft = mapDraftRow(row);
  const timeline = JSON.parse(String(row.timeline_json)) as Timeline;
  const assetsById = getProjectAssetsMap(projectId);
  res.json({
    draft,
    timeline,
    assetUrls: resolveTimelineAssetUrls(timeline, assetsById),
  });
});

workbenchRouter.get('/video-projects/:projectId/outputs', (req, res) => {
  const { projectId } = req.params;
  if (rejectMissingProject(res, projectId)) return;
  const renderRows = db
    .prepare(
      `SELECT * FROM jobs
       WHERE project_id = ? AND type = 'render' AND status = 'succeeded'
       ORDER BY created_at DESC LIMIT 40`,
    )
    .all(projectId) as Record<string, unknown>[];

  const renders = renderRows
    .map((row) => {
      const result = row.result_json
        ? (JSON.parse(String(row.result_json)) as { outputKey?: string })
        : null;
      const outputKey = result?.outputKey;
      if (!outputKey) return null;
      const localPath = resolveStoragePath(outputKey);
      const exists = fs.existsSync(localPath);
      const sizeBytes = exists ? fs.statSync(localPath).size : 0;
      return {
        jobId: String(row.id),
        draftRevision: row.draft_revision != null ? Number(row.draft_revision) : null,
        outputKey,
        downloadUrl: createDownloadUrl(outputKey, 3600),
        localPath: outputKey,
        exists,
        sizeBytes,
        createdAt: String(row.created_at),
      };
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  const avatarRows = db
    .prepare(
      `SELECT * FROM assets
       WHERE project_id = ? AND kind = 'avatar' AND status = 'ready'
       ORDER BY created_at DESC LIMIT 60`,
    )
    .all(projectId) as Record<string, unknown>[];

  const avatarClips = avatarRows.map((row) => {
    const asset = mapAssetRow(row);
    const localPath = resolveStoragePath(asset.storageKey);
    return {
      id: asset.id,
      name: asset.name,
      mimeType: asset.mimeType,
      previewUrl: createDownloadUrl(asset.storageKey, 3600),
      localPath: asset.storageKey,
      exists: fs.existsSync(localPath),
      width: asset.width ?? null,
      height: asset.height ?? null,
      durationMs: asset.durationMs ?? null,
      sizeBytes: asset.sizeBytes,
      createdAt: asset.createdAt,
    };
  });

  const voiceRows = db
    .prepare(
      `SELECT * FROM assets
       WHERE project_id = ? AND kind = 'narration' AND status = 'ready'
       ORDER BY created_at DESC LIMIT 60`,
    )
    .all(projectId) as Record<string, unknown>[];

  const voiceClips = voiceRows.map((row) => {
    const asset = mapAssetRow(row);
    const localPath = resolveStoragePath(asset.storageKey);
    return {
      id: asset.id,
      name: asset.name,
      mimeType: asset.mimeType,
      previewUrl: createDownloadUrl(asset.storageKey, 3600),
      localPath: asset.storageKey,
      exists: fs.existsSync(localPath),
      durationMs: asset.durationMs ?? null,
      sizeBytes: asset.sizeBytes,
      createdAt: asset.createdAt,
    };
  });

  res.json({
    renders,
    avatarClips,
    voiceClips,
    storageDirs: {
      rendersDir: `projects/${projectId}/renders`,
      avatarsDir: `projects/${projectId}/avatars`,
      narrationsDir: `projects/${projectId}/narrations`,
    },
  });
});

const PROJECT_FOLDER_TARGETS = new Set(['renders', 'avatars', 'narrations', 'assets']);

function resolveProjectFolder(
  projectId: string,
  target: string,
):
  | { ok: true; relativePath: string; absolutePath: string }
  | { ok: false; status: number; code: string; error: string } {
  if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) {
    return { ok: false, status: 400, code: 'INVALID_PROJECT_ID', error: '项目编号格式不正确' };
  }
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
  if (!project) {
    return { ok: false, status: 404, code: 'PROJECT_NOT_FOUND', error: '找不到这个项目' };
  }
  if (!PROJECT_FOLDER_TARGETS.has(target)) {
    return {
      ok: false,
      status: 400,
      code: 'FOLDER_NOT_IN_PROJECT',
      error: '该目录不属于当前项目',
    };
  }
  const relativePath = `projects/${projectId}/${target}`;
  const storageRoot = path.resolve(config.storageDir);
  const absolutePath = path.resolve(storageRoot, relativePath);
  if (absolutePath !== storageRoot && !absolutePath.startsWith(storageRoot + path.sep)) {
    return { ok: false, status: 400, code: 'INVALID_TARGET', error: '目标目录不合法' };
  }
  return { ok: true, relativePath, absolutePath };
}

workbenchRouter.post('/workbench/open-folder', async (req, res) => {
  const target = String(req.body?.target || 'avatars');
  const projectId = String(req.body?.projectId || 'proj_default').trim();
  const assetId = typeof req.body?.assetId === 'string' ? req.body.assetId.trim() : '';

  let relativePath = '';
  let openPath = '';
  let selectFile = false;

  if (assetId) {
    if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) {
      res.status(400).json({ code: 'INVALID_PROJECT_ID', error: '项目编号格式不正确' });
      return;
    }
    const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
    if (!project) {
      res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: '找不到这个项目' });
      return;
    }
    const row = db
      .prepare('SELECT storage_key FROM assets WHERE id = ? AND project_id = ?')
      .get(assetId, projectId) as { storage_key?: string } | undefined;
    if (!row?.storage_key) {
      res.status(404).json({ code: 'ASSET_NOT_FOUND', error: '找不到对应的本地文件' });
      return;
    }
    const storageRoot = path.resolve(config.storageDir);
    const absFile = path.resolve(storageRoot, row.storage_key);
    if (absFile !== storageRoot && !absFile.startsWith(storageRoot + path.sep)) {
      res.status(400).json({ code: 'INVALID_TARGET', error: '目标路径不合法' });
      return;
    }
    relativePath = row.storage_key;
    if (fs.existsSync(absFile)) {
      openPath = absFile;
      selectFile = true;
    } else {
      const parentDir = path.dirname(absFile);
      fs.mkdirSync(parentDir, { recursive: true });
      openPath = parentDir;
    }
  } else {
    const resolved = resolveProjectFolder(projectId, target);
    if (!resolved.ok) {
      res.status(resolved.status).json({ code: resolved.code, error: resolved.error });
      return;
    }
    fs.mkdirSync(resolved.absolutePath, { recursive: true });
    relativePath = resolved.relativePath;
    openPath = resolved.absolutePath;
  }

  if (process.env.DHW_SKIP_OPEN_FOLDER === '1') {
    res.json({
      opened: true,
      projectId,
      target,
      ...(assetId ? { assetId } : {}),
      relativePath,
    });
    return;
  }
  try {
    const cmd =
      process.platform === 'win32'
        ? 'explorer.exe'
        : process.platform === 'darwin'
          ? 'open'
          : 'xdg-open';
    const args = selectFile
      ? process.platform === 'win32'
        ? ['/select,', openPath]
        : process.platform === 'darwin'
          ? ['-R', openPath]
          : [path.dirname(openPath)]
      : [openPath];
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
    res.json({
      opened: true,
      projectId,
      target,
      ...(assetId ? { assetId } : {}),
      relativePath,
    });
  } catch (err) {
    console.error('[workbench/open-folder] Spawn failed:', err);
    res.status(500).json({
      code: 'OPEN_FOLDER_FAILED',
      error: '无法在当前系统环境中打开本地文件夹',
    });
  }
});

workbenchRouter.get('/video-projects/:projectId/drafts/:revision', (req, res) => {
  const { projectId, revision } = req.params;
  const row = db
    .prepare('SELECT * FROM drafts WHERE project_id = ? AND revision = ?')
    .get(projectId, Number(revision)) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Draft revision not found' });
    return;
  }

  const draft = mapDraftRow(row);
  const timeline = JSON.parse(draft.timelineJson) as Timeline;
  const assetsById = getProjectAssetsMap(projectId);
  const validation = validateTimelineWithAssets(timeline, assetsById);

  res.json({
    draft,
    timeline,
    assetUrls: resolveTimelineAssetUrls(timeline, assetsById),
    validation,
  });
});

workbenchRouter.put('/video-projects/:projectId/drafts/:revision', (req, res) => {
  const { projectId } = req.params;
  const baseRevision = Number(req.params.revision);
  const overwrite = req.body?.overwrite === true;

  const rawTimeline = req.body?.timeline;
  const assetsById = getProjectAssetsMap(projectId);
  const validation = validateTimelineWithAssets(rawTimeline, assetsById);
  if (!validation.ok || !validation.timeline) {
    res.status(400).json({ error: 'Invalid timeline', details: validation.errors });
    return;
  }

  let draftId: string;
  try {
    const inserted = insertDraftRevision({
      projectId,
      timeline: validation.timeline,
      narrationAssetId: validation.timeline.narration.assetId,
      status: 'ready',
      expectedBaseRevision: overwrite ? undefined : baseRevision,
    });
    draftId = inserted.draftId;
  } catch (err) {
    if (err instanceof WorkbenchRouteError) {
      res.status(err.statusCode).json({
        code: err.statusCode === 409 ? 'DRAFT_CONFLICT' : 'WORKBENCH_ERROR',
        error: err.message,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }
    throw err;
  }

  const draft = mapDraftRow(
    db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId) as Record<string, unknown>,
  );

  res.json({
    draft,
    timeline: validation.timeline,
    assetUrls: resolveTimelineAssetUrls(validation.timeline, assetsById),
    warnings: validation.warnings,
  });
});

const avatarClipsRequestSchema = z.object({
  requestId: z.string().trim().min(1).optional(),
  portraitAssetId: z.string().trim().min(1).optional(),
  performancePrompt: z.string().optional(),
  channel: z
    .enum(['auto', 'heygen-direct', 'fal-heygen', 'local-ffmpeg'])
    .optional(),
  model: z.enum(['heygen-avatar-6-turbo', 'heygen-avatar-6']).optional(),
  resolution: z.enum(['1080p', '2k']).optional(),
  allowLocalFallback: z.boolean().optional(),
});

workbenchRouter.post(
  '/video-projects/:projectId/drafts/:revision/avatar-clips',
  async (req, res) => {
    const parsedBody = avatarClipsRequestSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      res.status(400).json({
        error:
          parsedBody.error.issues[0]?.message ||
          'Invalid avatar clip generation parameters',
        details: parsedBody.error.flatten(),
      });
      return;
    }

    const { projectId } = req.params;
    const baseRevision = Number(req.params.revision);

    const row = db
      .prepare('SELECT * FROM drafts WHERE project_id = ? AND revision = ?')
      .get(projectId, baseRevision) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Draft revision not found' });
      return;
    }

    const timeline = JSON.parse(String(row.timeline_json)) as Timeline;
    let assetsById = getProjectAssetsMap(projectId);

    const narrationAsset = assetsById.get(timeline.narration.assetId);
    if (!narrationAsset || narrationAsset.status !== 'ready') {
      res.status(400).json({ error: '口播素材缺失或尚未就绪' });
      return;
    }

    const defaultProfile = getDefaultAvatarProfile(projectId);
    const explicitPortrait = parsedBody.data.portraitAssetId
      ? assetsById.get(parsedBody.data.portraitAssetId)
      : undefined;
    let fallbackPortrait =
      explicitPortrait && explicitPortrait.status === 'ready'
        ? explicitPortrait
        : defaultProfile
          ? assetsById.get(defaultProfile.primaryImageAssetId)
          : undefined;
    if (!fallbackPortrait || fallbackPortrait.status !== 'ready') {
      const importId =
        defaultProfile?.primaryImageAssetId || parsedBody.data.portraitAssetId;
      if (importId) {
        try {
          const localId = ensureAssetInProject(projectId, importId);
          assetsById = getProjectAssetsMap(projectId);
          fallbackPortrait = assetsById.get(localId);
        } catch {
          fallbackPortrait = undefined;
        }
      }
    }
    if (!fallbackPortrait || fallbackPortrait.status !== 'ready') {
      fallbackPortrait = firstReadyAsset(assetsById, (a) => a.kind === 'portrait');
    }

    const avatarClipEntries = timeline.clips
      .map((clip, index) => ({ clip, index }))
      .filter((item) => item.clip.kind === 'avatar');
    const fps = timeline.canvas.fps || 30;
    const totalAvatarDurationSec = avatarClipEntries.reduce(
      (sum, item) => sum + Math.max(0, (item.clip.endFrame - item.clip.startFrame) / fps),
      0,
    );
    const billedSeconds = avatarClipEntries.reduce(
      (sum, item) =>
        sum + Math.ceil(Math.max(0, (item.clip.endFrame - item.clip.startFrame) / fps)),
      0,
    );
    const progressReqId = parsedBody.data.requestId;

    // V-102 / F-18: block HeyGen preflight failures before any upstream submit, including auto when a key is configured.
    const requestedChannel = parsedBody.data.channel || 'auto';
    const heygenWouldRun =
      requestedChannel === 'heygen-direct' ||
      (requestedChannel === 'auto' && hasEffectiveHeyGenKey());
    if (heygenWouldRun) {
      const localBlockers: string[] = [];
      const eff = getEffectiveHeyGenConfig();
      if (requestedChannel === 'heygen-direct' && !eff.apiKey) {
        localBlockers.push('尚未配置 HeyGen API Key，无法使用直连通道生成视频。');
      }
      avatarClipEntries.forEach(({ clip }, idx) => {
        const durSec = heygenClipDurationSec({
          startFrame: clip.startFrame,
          endFrame: clip.endFrame,
          fps,
          narrationDurationMs: narrationAsset.durationMs,
        });
        const durationBlock = heygenDurationBlocker(
          durSec,
          HEYGEN_USAGE_SPEC.clipDurationRangeSec,
        );
        if (durationBlock) {
          localBlockers.push(
            avatarClipEntries.length > 1 ? `第 ${idx + 1} 段：${durationBlock}` : durationBlock,
          );
        }
      });
      // K-02: Server-side max estimated USD guardrail (default $25/job, configurable via env)
      const maxJobUsd = Number(process.env.HEYGEN_MAX_ESTIMATED_USD_PER_JOB || 25);
      if (Number.isFinite(maxJobUsd) && maxJobUsd > 0) {
        const modelKey = parsedBody.data.model ?? eff.defaultModel;
        const resKey = parsedBody.data.resolution ?? eff.defaultResolution;
        const modelSpec =
          HEYGEN_USAGE_SPEC.models.find((m) => m.model === modelKey) ||
          HEYGEN_USAGE_SPEC.models[0];
        const usdPerSec =
          resKey === '2k' ? modelSpec.usdPerSec2k : modelSpec.usdPerSec1080p;
        const estUsd = Math.round(billedSeconds * usdPerSec * 10000) / 10000;
        if (estUsd > maxJobUsd) {
          localBlockers.push(
            `本次任务预估上限费用为 $${estUsd.toFixed(2)}，超过服务端单次安全上限（$${maxJobUsd.toFixed(2)}）。如需放宽请在环境变量中设置 HEYGEN_MAX_ESTIMATED_USD_PER_JOB。`,
          );
        }
      }
      if (localBlockers.length > 0) {
        updateAvatarClipsProgress(progressReqId, {
          stage: 'failed',
          progress: 100,
          detail: localBlockers[0],
          status: 'failed',
        });
        res.status(422).json({
          code: 'HEYGEN_PREFLIGHT_BLOCKED',
          error: localBlockers[0],
          details: localBlockers,
        });
        return;
      }
    }

    updateAvatarClipsProgress(progressReqId, {
      stage: 'preparing',
      progress: 5,
      detail: `准备生成 ${avatarClipEntries.length} 段数字人口播（出镜总长 ${totalAvatarDurationSec.toFixed(2)}s，预计计费 ${billedSeconds}s）`,
      totalClips: avatarClipEntries.length,
      completedClips: 0,
      currentClipIndex: 0,
      currentClipDurationSec: 0,
      totalAvatarDurationSec,
      billedSeconds,
      channel: parsedBody.data.channel || 'auto',
    });

    const generatedClips: GeneratedAvatarClipInfo[] = [];
    let channelUsed: string | undefined =
      parsedBody.data.channel && parsedBody.data.channel !== 'auto'
        ? parsedBody.data.channel
        : undefined;
    let degraded = false;
    let degradedFrom: string | null = null;
    let degradedReason: string | null = null;
    let fallbackCode: string | null = null;
    const generationStartedAt = Date.now();

    try {
      for (let seq = 0; seq < avatarClipEntries.length; seq++) {
        const { clip, index: i } = avatarClipEntries[seq];
        const clipDurSec = Math.max(0, (clip.endFrame - clip.startFrame) / fps);

        const currentAsset = assetsById.get(clip.assetId);
        // If caller explicitly chose a portrait (e.g. from synced Avatar Profile), always honor it!
        const portraitToUse =
          explicitPortrait ||
          (currentAsset && currentAsset.kind === 'portrait'
            ? currentAsset
            : fallbackPortrait || currentAsset);

        if (!portraitToUse) {
          updateAvatarClipsProgress(progressReqId, {
            stage: 'failed',
            progress: 100,
            detail: `第 ${seq + 1} 段缺少可用形象图素材`,
            status: 'failed',
          });
          res.status(400).json({ error: `第 ${seq + 1} 段缺少可用形象图素材` });
          return;
        }

        const clipCount = Math.max(1, avatarClipEntries.length);
        let stageName = 'generating';
        let stageDetail = `正在生成第 ${seq + 1}/${avatarClipEntries.length} 段口播（${clipDurSec.toFixed(2)} 秒，形象：${portraitToUse.name}）`;
        let liveProgress = mapClipProgressToOverall(seq, clipCount, 8);
        let stageCeiling = mapClipProgressToOverall(seq, clipCount, 20);
        const elapsedNote = () =>
          `已耗时 ${((Date.now() - generationStartedAt) / 1000).toFixed(1)} 秒`;
        updateAvatarClipsProgress(progressReqId, {
          stage: stageName,
          progress: liveProgress,
          detail: `${stageDetail}，${elapsedNote()}`,
          completedClips: seq,
          currentClipIndex: seq + 1,
          currentClipDurationSec: clipDurSec,
        });
        const progressTimer = setInterval(() => {
          liveProgress = tickProgressWithinStage(liveProgress, stageCeiling);
          updateAvatarClipsProgress(progressReqId, {
            stage: stageName,
            progress: liveProgress,
            detail: `${stageDetail}，${elapsedNote()}`,
            completedClips: seq,
            currentClipIndex: seq + 1,
            currentClipDurationSec: clipDurSec,
          });
        }, 700);

        const matchedProfile = findAvatarProfileByPrimaryAsset(projectId, portraitToUse.id);
        let resClip: Awaited<ReturnType<typeof getOrCreateAvatarClip>>;
        try {
          resClip = await getOrCreateAvatarClip({
            projectId,
            portraitAsset: portraitToUse,
            narrationAsset,
            startFrame: clip.startFrame,
            endFrame: clip.endFrame,
            fps: timeline.canvas.fps,
            channel: parsedBody.data.channel,
            model: parsedBody.data.model ?? defaultProfile?.defaultModel,
            resolution: parsedBody.data.resolution ?? defaultProfile?.defaultResolution,
            performancePrompt:
              parsedBody.data.performancePrompt ?? (defaultProfile?.motionPrompt || undefined),
            heygenAssetId: matchedProfile?.heygenAssetId ?? null,
            allowLocalFallback: parsedBody.data.allowLocalFallback,
            onHeyGenAssetIdResolved: matchedProfile
              ? (resolvedId) => updateAvatarProfileHeyGenAssetId(matchedProfile.id, resolvedId)
              : undefined,
            onProgress: (event) => {
              stageName = event.stage;
              stageDetail = `第 ${seq + 1}/${avatarClipEntries.length} 段：${event.detail}`;
              const mapped = mapClipProgressToOverall(seq, clipCount, event.clipProgress);
              liveProgress = Math.max(liveProgress, mapped);
              stageCeiling = Math.min(
                96,
                mapClipProgressToOverall(seq, clipCount, Math.min(100, event.clipProgress + 12)),
              );
              updateAvatarClipsProgress(progressReqId, {
                stage: stageName,
                progress: liveProgress,
                detail: `${stageDetail}，${elapsedNote()}`,
                completedClips: seq,
                currentClipIndex: seq + 1,
                currentClipDurationSec: clipDurSec,
              });
            },
          });
        } finally {
          clearInterval(progressTimer);
        }

        channelUsed = resClip.channelUsed;
        if (resClip.fallback || resClip.degraded) {
          degraded = true;
          degradedFrom = resClip.degradedFrom ?? degradedFrom;
          degradedReason = resClip.fallbackReason ?? resClip.degradedReason ?? degradedReason;
          fallbackCode = resClip.fallbackCode ?? fallbackCode;
        }
        clip.assetId = resClip.assetId;
        clip.sourceStartFrame = 0;
        clip.muted = true;
        generatedClips.push({
          clipIndex: i,
          assetId: resClip.assetId,
          cached: resClip.cached,
          provider: resClip.provider,
          providerJobId: resClip.providerJobId ?? null,
          degraded: resClip.degraded,
          degradedFrom: resClip.degradedFrom ?? null,
          degradedReason: resClip.degradedReason ?? null,
          fallback: Boolean(resClip.fallback),
          fallbackReason: resClip.fallbackReason ?? null,
          fallbackCode: resClip.fallbackCode ?? null,
        });

        const donePct =
          10 + Math.round(((seq + 1) / Math.max(1, avatarClipEntries.length)) * 82);
        updateAvatarClipsProgress(progressReqId, {
          stage: 'clip_done',
          progress: donePct,
          detail: `第 ${seq + 1}/${avatarClipEntries.length} 段已完成（${resClip.cached ? '命中本地缓存' : resClip.provider}，资产 ${resClip.assetId}）`,
          completedClips: seq + 1,
          currentClipIndex: seq + 1,
          currentClipDurationSec: clipDurSec,
          channel: channelUsed,
        });
      }

      assetsById = getProjectAssetsMap(projectId);
      const validation = validateTimelineWithAssets(timeline, assetsById);
      if (!validation.ok || !validation.timeline) {
        updateAvatarClipsProgress(progressReqId, {
          stage: 'failed',
          progress: 100,
          detail: `时间线校验失败：${validation.errors.join('；')}`,
          status: 'failed',
        });
        res.status(400).json({
          error: 'Timeline validation failed after avatar generation',
          details: validation.errors,
        });
        return;
      }

      const jobId = `job_${crypto.randomUUID().slice(0, 12)}`;
      const { draftId, revision: newRevision } = insertDraftRevision({
        projectId,
        timeline: validation.timeline,
        narrationAssetId: validation.timeline.narration.assetId,
        status: 'ready',
        job: {
          id: jobId,
          type: 'avatar_clips',
          resultJson: JSON.stringify({ generatedClips, channelUsed }),
        },
      });

      const draft = mapDraftRow(
        db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId) as Record<
          string,
          unknown
        >,
      );

      const outcome = describeAvatarOutcome({
        fallback: degraded,
        fallbackReason: degradedReason,
        degraded,
        degradedReason,
        channelUsed,
        clipsGenerated: generatedClips.length,
      });
      updateAvatarClipsProgress(progressReqId, {
        stage: degraded ? 'degraded' : 'completed',
        progress: 100,
        detail: outcome.detail,
        completedClips: generatedClips.length,
        channel: channelUsed,
        status: degraded ? 'degraded' : 'completed',
      });

      res.json({
        revision: newRevision,
        jobId,
        clipsGenerated: generatedClips.length,
        channelUsed,
        degraded,
        degradedFrom,
        degradedReason,
        fallback: degraded,
        fallbackReason: degraded ? degradedReason : null,
        fallbackCode: degraded ? fallbackCode : null,
        draft,
        timeline: validation.timeline,
        assetUrls: resolveTimelineAssetUrls(validation.timeline, assetsById),
        generatedClips,
      });
    } catch (err) {
      const providerError =
        err instanceof HeyGenApiError
          ? userFacingProviderMessage({
              status: err.statusCode,
              code: err.code,
              message: err.message,
            })
          : err instanceof AvatarProviderError
            ? userFacingProviderMessage({
                status: err.statusCode,
                code: err.code,
                message: err.message,
              })
            : userFacingProviderMessage({
                message: err instanceof Error ? err.message : String(err),
              });
      const friendlyMsg =
        err instanceof AvatarProviderError && err.code === 'HEYGEN_PREFLIGHT_BLOCKED'
          ? err.message
          : providerError.message;
      if (providerError.technical) {
        console.warn(`[avatar] upstream detail: ${providerError.technical}`);
      }
      updateAvatarClipsProgress(progressReqId, {
        stage: 'failed',
        progress: 100,
        detail: `生成中断：${friendlyMsg}`,
        status: 'failed',
      });
      if (err instanceof HeyGenApiError) {
        res.status(err.statusCode).json({
          error: friendlyMsg,
          rawError: err.message,
          errorCode: err.code,
          ...(err.requestId ? { requestId: err.requestId } : {}),
          channel: parsedBody.data.channel || 'heygen-direct',
        });
        return;
      }
      if (err instanceof AvatarProviderError) {
        res.status(err.statusCode).json({
          error: friendlyMsg,
          rawError: err.message,
          errorCode: err.code,
          channel: err.channel,
        });
        return;
      }
      res.status(500).json({
        error: friendlyMsg,
        rawError: err instanceof Error ? err.message : String(err),
        ...(parsedBody.data.channel ? { channel: parsedBody.data.channel } : {}),
      });
    }
  },
);

workbenchRouter.post('/video-projects/:projectId/renders', (req, res) => {
  const { projectId } = req.params;
  const draftRevision = Number(req.body?.draftRevision);
  if (!Number.isInteger(draftRevision) || draftRevision <= 0) {
    res.status(400).json({
      code: 'INVALID_DRAFT_REVISION',
      error: 'draftRevision must be a positive integer',
    });
    return;
  }
  const idempotencyKey = req.header('Idempotency-Key') || null;
  if (!idempotencyKey) {
    const activeExisting = db
      .prepare(
        `SELECT * FROM jobs
         WHERE project_id = ? AND type = 'render' AND draft_revision = ?
           AND status IN ('queued', 'running')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(projectId, draftRevision) as Record<string, unknown> | undefined;
    if (activeExisting) {
      res.status(202).json({ job: mapJobRow(activeExisting), reused: true });
      return;
    }
  }
  try {
    const result = submitRenderForDraft({
      projectId,
      draftRevision,
      idempotencyKey,
    });
    res.status(202).json(result);
  } catch (err) {
    if (err instanceof WorkbenchRouteError) {
      res.status(err.statusCode).json({
        error: err.message,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }
    throw err;
  }
});

workbenchRouter.get('/video-projects/:projectId/jobs', (req, res) => {
  if (rejectMissingProject(res, req.params.projectId)) return;
  const rows = db
    .prepare('SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(req.params.projectId) as Record<string, unknown>[];
  res.json({ jobs: rows.map(mapJobRow) });
});

workbenchRouter.get('/video-jobs/:jobId', (req, res) => {
  const row = db
    .prepare('SELECT * FROM jobs WHERE id = ?')
    .get(req.params.jobId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Job not found' });
    return;
  }
  const job = mapJobRow(row);
  res.json({
    job,
    result: job.resultJson ? JSON.parse(job.resultJson) : null,
  });
});

workbenchRouter.get('/video-jobs/:jobId/download', (req, res) => {
  const row = db
    .prepare('SELECT * FROM jobs WHERE id = ?')
    .get(req.params.jobId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Job not found' });
    return;
  }
  const job = mapJobRow(row);
  if (job.status !== 'succeeded' || !job.resultJson) {
    res.status(409).json({ error: 'Render output is not ready yet' });
    return;
  }
  const result = JSON.parse(job.resultJson) as { outputKey?: string };
  if (!result.outputKey) {
    res.status(500).json({ error: 'Missing outputKey in job result' });
    return;
  }

  res.json({
    downloadUrl: createDownloadUrl(result.outputKey, 3600),
    outputKey: result.outputKey,
    metadata: result,
  });
});

workbenchRouter.post('/video-projects/:projectId/demo-assets', async (req, res) => {
  const { projectId } = req.params;
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  try {
    const now = new Date().toISOString();
    const specs: Array<{
      kind: AssetKind;
      name: string;
      mimeType: string;
      ext: string;
      ffmpegArgs: (outPath: string) => string[];
    }> = [
      {
        kind: 'portrait',
        name: '演示数字人形象.png',
        mimeType: 'image/png',
        ext: '.png',
        ffmpegArgs: (outPath) => [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=#0f2942:s=1080x1920:d=1',
          '-vf',
          'drawbox=x=240:y=380:w=600:h=820:color=#0ea5e9@0.28:t=fill,drawbox=x=390:y=460:w=300:h=300:color=#38bdf8@0.55:t=fill,drawbox=x=320:y=820:w=440:h=360:color=#0284c7@0.48:t=fill',
          '-frames:v',
          '1',
          outPath,
        ],
      },
      {
        kind: 'broll',
        name: '演示产品录屏.mp4',
        mimeType: 'video/mp4',
        ext: '.mp4',
        ffmpegArgs: (outPath) => [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=1080x1920:rate=30:duration=10',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-pix_fmt',
          'yuv420p',
          '-an',
          outPath,
        ],
      },
      {
        kind: 'music',
        name: '演示背景配乐.wav',
        mimeType: 'audio/wav',
        ext: '.wav',
        ffmpegArgs: (outPath) => [
          '-y',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=196:duration=15',
          '-af',
          'volume=0.06',
          '-acodec',
          'pcm_s16le',
          '-ar',
          '44100',
          '-ac',
          '1',
          outPath,
        ],
      },
    ];

    const created: Array<AssetRecord & { previewUrl: string }> = [];
    for (const spec of specs) {
      const assetId = `ast_${crypto.randomUUID().slice(0, 12)}`;
      const storageKey = `projects/${projectId}/assets/${assetId}${spec.ext}`;
      const absPath = resolveStoragePath(storageKey);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });

      await execFileAsync(FFMPEG_BIN, spec.ffmpegArgs(absPath));
      const probe = await probeMedia(absPath);

      db.prepare(
        `INSERT INTO assets (
          id, project_id, kind, name, mime_type, storage_key, sha256,
          size_bytes, width, height, duration_ms, fps, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
      ).run(
        assetId,
        projectId,
        spec.kind,
        spec.name,
        spec.mimeType,
        storageKey,
        probe.sha256,
        probe.sizeBytes,
        probe.width,
        probe.height,
        probe.durationMs,
        probe.fps,
        now,
      );

      const row = db
        .prepare('SELECT * FROM assets WHERE id = ?')
        .get(assetId) as Record<string, unknown>;
      const asset = mapAssetRow(row);
      created.push({
        ...asset,
        previewUrl: createDownloadUrl(asset.storageKey, 3600),
      });
    }

    res.status(201).json({
      assets: created,
      message: `已入库 ${created.length} 个演示素材`,
    });
  } catch (err) {
    if (isMissingMediaToolError(err)) {
      res.status(503).json({
        code: 'FFMPEG_MISSING',
        error: '服务器未安装 FFmpeg/FFprobe，无法生成演示素材。请打开「环境体检」安装修复。',
      });
      return;
    }
    res.status(500).json({
      code: 'DEMO_ASSETS_FAILED',
      error: '生成演示素材失败，请稍后重试',
    });
  }
});
