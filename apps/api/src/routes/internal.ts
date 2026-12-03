import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import { z } from 'zod';
import type {
  RenderAssetDownloadInfo,
  RenderClaimRequest,
  RenderCompleteRequest,
  RenderFailRequest,
  RenderHeartbeatRequest,
  Timeline,
} from '@dh/shared';
import { config } from '../config.js';
import { db } from '../db.js';
import { safeTokenEqual } from '../security.js';
import { createDownloadUrl, createUploadUrl, resolveStoragePath } from '../storage.js';
import { getProjectAssetsMap } from './workbench.js';

export const internalRouter: express.Router = express.Router();

const heartbeatBodySchema = z.object({
  workerId: z.string().trim().min(1).max(128).optional(),
  leaseToken: z.string().min(1),
  stage: z.string().trim().min(1).max(64),
  progress: z.number().finite().min(0).max(1),
  refreshUrls: z.boolean().optional(),
});

const completeBodySchema = z.object({
  workerId: z.string().trim().min(1).max(128).optional(),
  leaseToken: z.string().min(1),
  outputKey: z.string().min(1),
  durationMs: z.number().finite().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  sizeBytes: z.number().int().nonnegative(),
  videoCodec: z.string().trim().min(1).max(64),
  audioCodec: z.string().trim().min(1).max(64),
  sha256: z.string().trim().regex(/^[a-f0-9]{64}$/i).optional(),
});

const RENDER_LEASE_MS =
  Math.max(30, Number(process.env.RENDER_LEASE_SECONDS || 120)) * 1000;

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function isLeaseValid(
  row: Record<string, unknown> | undefined,
  leaseToken: string,
  nowIso: string,
): row is Record<string, unknown> {
  if (!row || row.status !== 'running' || row.lease_token !== leaseToken) {
    return false;
  }
  if (row.lease_expires_at && String(row.lease_expires_at) < nowIso) {
    return false;
  }
  return true;
}

const failBodySchema = z.object({
  workerId: z.string().trim().min(1).max(128).optional(),
  leaseToken: z.string().min(1),
  stage: z.string().trim().min(1).max(64).optional(),
  errorCode: z.string().trim().min(1).max(128).optional(),
  errorMessage: z.string().trim().max(4000).optional(),
  retryable: z.boolean().optional(),
});

let lastWorkerPollAt = 0;

export function isWorkerOnline(): boolean {
  return Date.now() - lastWorkerPollAt < 15_000;
}

internalRouter.use((req, res, next) => {
  const token = req.header('X-Worker-Token');
  if (!safeTokenEqual(token, config.workerToken)) {
    res.status(401).json({ error: 'Unauthorized worker token' });
    return;
  }
  lastWorkerPollAt = Date.now();
  next();
});

function buildAssetsDownloadMap(
  projectId: string,
  timeline: Timeline,
): Record<string, RenderAssetDownloadInfo> {
  const assetsById = getProjectAssetsMap(projectId);
  const ids = new Set<string>([timeline.narration.assetId]);
  if (timeline.music?.assetId) ids.add(timeline.music.assetId);
  for (const c of timeline.clips) ids.add(c.assetId);

  const out: Record<string, RenderAssetDownloadInfo> = {};
  for (const id of ids) {
    const a = assetsById.get(id);
    if (a && a.status === 'ready') {
      out[id] = {
        assetId: a.id,
        kind: a.kind,
        mimeType: a.mimeType,
        url: createDownloadUrl(a.storageKey, 1800),
        sha256: a.sha256,
        sizeBytes: a.sizeBytes,
      };
    }
  }
  return out;
}

internalRouter.post('/render-jobs/claim', (req, res) => {
  const body = req.body as RenderClaimRequest;
  const workerId = String(body?.workerId || '').trim();
  const supportedTemplates = Array.isArray(body?.supportedTemplates)
    ? body.supportedTemplates
    : [];

  if (!workerId || supportedTemplates.length === 0) {
    res.status(400).json({ error: 'workerId and supportedTemplates are required' });
    return;
  }

  const nowIso = new Date().toISOString();
  const leaseExpiresAt = new Date(Date.now() + RENDER_LEASE_MS).toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    // Reclaim expired leases
    const expired = db
      .prepare(
        `SELECT id, attempt, max_attempts FROM jobs
         WHERE type = 'render' AND status = 'running' AND lease_expires_at < ?`,
      )
      .all(nowIso) as Array<{ id: string; attempt: number; max_attempts: number }>;

    for (const job of expired) {
      db.prepare(
        `UPDATE render_attempts
         SET status = 'expired', finished_at = ?, error_code = 'LEASE_EXPIRED'
         WHERE job_id = ? AND attempt = ? AND status = 'running'`,
      ).run(nowIso, job.id, job.attempt);

      if (job.attempt < job.max_attempts) {
        db.prepare(
          `UPDATE jobs
           SET status = 'queued', stage = 'requeued', lease_token = NULL,
               lease_expires_at = NULL, worker_id = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, job.id);
      } else {
        db.prepare(
          `UPDATE jobs
           SET status = 'failed', stage = 'failed', error_code = 'LEASE_EXPIRED',
               error_message = 'Render worker lease expired after max attempts', updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, job.id);
      }
    }

    const queuedJobs = db
      .prepare(
        `SELECT * FROM jobs
         WHERE type = 'render' AND status = 'queued'
         ORDER BY created_at ASC`,
      )
      .all() as Record<string, unknown>[];

    const matched = queuedJobs.find((row) => {
      const payload = JSON.parse(String(row.payload_json || '{}')) as {
        templateId?: string;
        templateVersion?: string;
      };
      return supportedTemplates.some(
        (t) =>
          t.templateId === payload.templateId &&
          t.templateVersion === payload.templateVersion,
      );
    });

    if (!matched) {
      db.exec('COMMIT');
      res.status(204).end();
      return;
    }

    const jobId = String(matched.id);
    const projectId = String(matched.project_id);
    const nextAttempt = Number(matched.attempt || 0) + 1;
    const leaseToken = crypto.randomUUID();
    const outputKey = `projects/${projectId}/renders/${jobId}/attempt-${nextAttempt}.mp4`;
    const attemptId = `att_${crypto.randomUUID().slice(0, 12)}`;

    const payload = JSON.parse(String(matched.payload_json)) as {
      templateId: string;
      templateVersion: string;
      timeline: Timeline;
    };

    db.prepare(
      `UPDATE jobs
       SET status = 'running', stage = 'downloading', progress = 0.05,
           attempt = ?, lease_token = ?, lease_expires_at = ?,
           worker_id = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextAttempt, leaseToken, leaseExpiresAt, workerId, nowIso, jobId);

    db.prepare(
      `INSERT INTO render_attempts (
        id, job_id, attempt, worker_id, lease_token, output_key, status, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
    ).run(attemptId, jobId, nextAttempt, workerId, leaseToken, outputKey, nowIso);

    db.exec('COMMIT');

    res.json({
      jobId,
      projectId,
      draftRevision: Number(matched.draft_revision),
      attempt: nextAttempt,
      leaseToken,
      leaseExpiresAt,
      templateId: payload.templateId,
      templateVersion: payload.templateVersion,
      timeline: payload.timeline,
      assets: buildAssetsDownloadMap(projectId, payload.timeline),
      outputUploadUrl: createUploadUrl(outputKey, 1800),
      outputKey,
    });
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // transaction already committed or rolled back
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

internalRouter.post('/render-jobs/:jobId/heartbeat', (req, res) => {
  const { jobId } = req.params;
  const parsed = heartbeatBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid heartbeat payload',
      details: parsed.error.flatten(),
    });
    return;
  }
  const body = parsed.data as RenderHeartbeatRequest;

  const nowIso = new Date().toISOString();
  const row = db
    .prepare('SELECT * FROM jobs WHERE id = ?')
    .get(jobId) as Record<string, unknown> | undefined;
  if (!isLeaseValid(row, body.leaseToken, nowIso)) {
    res.status(409).json({ error: 'Invalid or expired leaseToken' });
    return;
  }

  const leaseExpiresAt = new Date(Date.now() + RENDER_LEASE_MS).toISOString();
  db.prepare(
    `UPDATE jobs
     SET stage = ?, progress = ?, lease_expires_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(body.stage, body.progress, leaseExpiresAt, nowIso, jobId);

  if (body.refreshUrls) {
    const payload = JSON.parse(String(row.payload_json)) as { timeline: Timeline };
    const attemptRow = db
      .prepare(
        `SELECT output_key FROM render_attempts
         WHERE job_id = ? AND lease_token = ?`,
      )
      .get(jobId, body.leaseToken) as { output_key: string } | undefined;

    res.json({
      leaseExpiresAt,
      assets: buildAssetsDownloadMap(String(row.project_id), payload.timeline),
      outputUploadUrl: attemptRow
        ? createUploadUrl(attemptRow.output_key, 1800)
        : undefined,
    });
    return;
  }

  res.json({ leaseExpiresAt });
});

internalRouter.post('/render-jobs/:jobId/complete', async (req, res) => {
  try {
    const { jobId } = req.params;
    const parsed = completeBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid complete payload',
        details: parsed.error.flatten(),
      });
      return;
    }
    const body = parsed.data as RenderCompleteRequest & { sha256?: string };
    const nowIso = new Date().toISOString();

    const row = db
      .prepare('SELECT * FROM jobs WHERE id = ?')
      .get(jobId) as Record<string, unknown> | undefined;
    if (!isLeaseValid(row, body.leaseToken, nowIso)) {
      res.status(409).json({ error: 'Invalid or expired leaseToken' });
      return;
    }

    const attemptRow = db
      .prepare(
        `SELECT * FROM render_attempts
         WHERE job_id = ? AND lease_token = ? AND output_key = ? AND status = 'running'`,
      )
      .get(jobId, body.leaseToken, body.outputKey) as Record<string, unknown> | undefined;

    if (!attemptRow) {
      res.status(409).json({ error: 'Output key does not match active render attempt' });
      return;
    }

    const absOutputPath = resolveStoragePath(body.outputKey);
    if (!fs.existsSync(absOutputPath)) {
      res.status(400).json({ error: 'Uploaded render output missing from storage' });
      return;
    }

    const diskStat = fs.statSync(absOutputPath);
    if (diskStat.size !== body.sizeBytes) {
      res.status(400).json({
        error: `Uploaded render output size mismatch (disk=${diskStat.size}, reported=${body.sizeBytes})`,
      });
      return;
    }
    if (body.sha256) {
      const actualSha = await computeFileSha256(absOutputPath);
      if (actualSha.toLowerCase() !== body.sha256.toLowerCase()) {
        res.status(400).json({ error: 'Uploaded render output SHA-256 mismatch' });
        return;
      }
    }

    const resultJson = JSON.stringify({
      outputKey: body.outputKey,
      durationMs: body.durationMs,
      width: body.width,
      height: body.height,
      sizeBytes: body.sizeBytes,
      videoCodec: body.videoCodec,
      audioCodec: body.audioCodec,
    });

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `UPDATE render_attempts
         SET status = 'succeeded', finished_at = ?
         WHERE id = ?`,
      ).run(nowIso, String(attemptRow.id));

      db.prepare(
        `UPDATE jobs
         SET status = 'succeeded', stage = 'completed', progress = 1,
             result_json = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(resultJson, nowIso, jobId);
      db.exec('COMMIT');
    } catch (txErr) {
      db.exec('ROLLBACK');
      throw txErr;
    }

    res.json({ ok: true, jobId, outputKey: body.outputKey });
  } catch (err) {
    console.error('[internal/complete] Failed:', err);
    res.status(500).json({ error: 'Failed to finalize render job' });
  }
});

internalRouter.post('/render-jobs/:jobId/fail', (req, res) => {
  const { jobId } = req.params;
  const parsed = failBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid fail payload',
      details: parsed.error.flatten(),
    });
    return;
  }
  const body = parsed.data as RenderFailRequest;
  const nowIso = new Date().toISOString();

  const row = db
    .prepare('SELECT * FROM jobs WHERE id = ?')
    .get(jobId) as Record<string, unknown> | undefined;
  if (!isLeaseValid(row, body.leaseToken, nowIso)) {
    res.status(409).json({ error: 'Invalid or expired leaseToken' });
    return;
  }

  db.prepare(
    `UPDATE render_attempts
     SET status = 'failed', finished_at = ?, error_code = ?, error_message = ?
     WHERE job_id = ? AND lease_token = ?`,
  ).run(nowIso, body.errorCode, body.errorMessage, jobId, body.leaseToken);

  const attempt = Number(row.attempt || 1);
  const maxAttempts = Number(row.max_attempts || 3);

  if (body.retryable && attempt < maxAttempts) {
    db.prepare(
      `UPDATE jobs
       SET status = 'queued', stage = 'requeued', error_code = ?, error_message = ?,
           lease_token = NULL, lease_expires_at = NULL, worker_id = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(body.errorCode, body.errorMessage, nowIso, jobId);
    res.json({ ok: true, status: 'queued' });
    return;
  }

  db.prepare(
    `UPDATE jobs
     SET status = 'failed', stage = ?, error_code = ?, error_message = ?,
         lease_token = NULL, lease_expires_at = NULL, updated_at = ?
     WHERE id = ?`,
  ).run(body.stage || 'failed', body.errorCode, body.errorMessage, nowIso, jobId);

  res.json({ ok: true, status: 'failed' });
});
