import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { bundle } from '@remotion/bundler';
import { makeCancelSignal, renderMedia, selectComposition } from '@remotion/renderer';
import dotenv from 'dotenv';
import type {
  RenderClaimResponse,
  RenderCompleteRequest,
  RenderFailRequest,
  RenderHeartbeatRequest,
  RenderHeartbeatResponse,
} from '@dh/shared';
import { TEMPLATE_ID, TEMPLATE_VERSION } from '@dh/templates';
import { startLocalAssetServer } from './asset-server.js';
import { ensureBrowserOnEDrive } from './browser.js';
import { verifyRenderedMp4 } from './probe.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../');
dotenv.config({ path: path.join(repoRoot, '.env') });

const runtimeRoot = process.env.RUNTIME_ROOT || path.join(repoRoot, 'runtime');
const dataDir = process.env.DATA_DIR || path.join(runtimeRoot, 'data');
const tempDir = process.env.TEMP_DIR || path.join(runtimeRoot, 'temp');
const bundlesDir = process.env.BUNDLES_DIR || path.join(runtimeRoot, 'bundles');
const browsersDir = process.env.BROWSERS_DIR || path.join(runtimeRoot, 'browsers');
const apiBase = process.env.PUBLIC_API_BASE || 'http://127.0.0.1:3001';

function resolveWorkerToken(): string {
  const envTok = process.env.WORKER_TOKEN?.trim() || '';
  if (envTok && envTok !== 'local-dev-worker-token') return envTok;
  const secretsPath = path.join(dataDir, '.secrets.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8')) as {
      workerToken?: string;
    };
    if (typeof parsed.workerToken === 'string' && parsed.workerToken.trim()) {
      return parsed.workerToken.trim();
    }
  } catch {
    // fallback empty until API creates secrets
  }
  return '';
}

let workerToken = resolveWorkerToken();
const workerId = process.env.WORKER_ID || 'local-win-worker-1';
const pollMs = Number(process.env.WORKER_POLL_MS || 2000);
const forceRebundle = process.env.FORCE_REBUNDLE === 'true';
const renderConcurrency = Math.max(1, Math.min(4, Number(process.env.RENDER_CONCURRENCY || 2)));
const offthreadVideoCacheSizeInBytes = Math.max(
  64 * 1024 * 1024,
  Number(process.env.REMOTION_OFFTHREAD_VIDEO_CACHE_BYTES || 256 * 1024 * 1024),
);
const renderFrameTimeoutMs = Math.max(30_000, Number(process.env.RENDER_FRAME_TIMEOUT_MS || 120_000));

fs.mkdirSync(tempDir, { recursive: true });
fs.mkdirSync(bundlesDir, { recursive: true });

function extFromMime(mime: string): string {
  if (mime.includes('mp4')) return '.mp4';
  if (mime.includes('webm')) return '.webm';
  if (mime.includes('quicktime')) return '.mov';
  if (mime.includes('wav')) return '.wav';
  if (mime.includes('mpeg')) return '.mp3';
  if (mime.includes('png')) return '.png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
  if (mime.includes('webp')) return '.webp';
  return '.bin';
}

async function ensureTemplateBundle(): Promise<string> {
  const outDir = path.join(bundlesDir, `${TEMPLATE_ID}@${TEMPLATE_VERSION}`);
  const indexHtml = path.join(outDir, 'index.html');
  if (!forceRebundle && fs.existsSync(indexHtml)) {
    console.log(`[@dh/render-worker] Reusing template bundle at ${outDir}`);
    return outDir;
  }

  const entryPoint = path.join(repoRoot, 'packages/templates/src/remotion-entry.ts');
  console.log(`[@dh/render-worker] Bundling template ${TEMPLATE_ID}@${TEMPLATE_VERSION} -> ${outDir}`);
  const bundled = await bundle({
    entryPoint,
    outDir,
    webpackOverride: (cfg) => ({
      ...cfg,
      resolve: {
        ...cfg.resolve,
        extensionAlias: {
          ...(cfg.resolve?.extensionAlias || {}),
          '.js': ['.ts', '.tsx', '.js'],
          '.jsx': ['.tsx', '.jsx'],
        },
      },
    }),
  });
  return bundled;
}

async function apiPost<T>(endpoint: string, body: unknown): Promise<{ status: number; data?: T }> {
  if (!workerToken) {
    workerToken = resolveWorkerToken();
  }
  const resp = await fetch(`${apiBase}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Worker-Token': workerToken,
    },
    body: JSON.stringify(body),
  });
  if (resp.status === 204) {
    return { status: 204 };
  }
  const text = await resp.text();
  const data = text ? (JSON.parse(text) as T) : undefined;
  if (!resp.ok) {
    throw new Error(`API ${endpoint} failed (${resp.status}): ${text}`);
  }
  return { status: resp.status, data };
}

async function processJob(
  claim: RenderClaimResponse,
  bundleLocation: string,
  browserExecutable: string,
): Promise<void> {
  const jobTempDir = path.join(tempDir, `${claim.jobId}-attempt-${claim.attempt}`);
  fs.mkdirSync(jobTempDir, { recursive: true });

  let stage: RenderHeartbeatRequest['stage'] = 'downloading';
  let progress = 0.05;
  let leaseLost = false;
  let assetServer: Awaited<ReturnType<typeof startLocalAssetServer>> | null = null;
  const { cancelSignal, cancel } = makeCancelSignal();

  const heartbeatTimer = setInterval(() => {
    apiPost<RenderHeartbeatResponse>(`/internal/render-jobs/${claim.jobId}/heartbeat`, {
      workerId,
      leaseToken: claim.leaseToken,
      stage,
      progress,
    } satisfies RenderHeartbeatRequest).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[@dh/render-worker] Heartbeat error for ${claim.jobId}:`, msg);
      if (msg.includes('(409)')) {
        leaseLost = true;
        cancel();
      }
    });
  }, 5000);

  try {
    console.log(
      `[@dh/render-worker] Claimed ${claim.jobId} (attempt ${claim.attempt}, rev ${claim.draftRevision})`,
    );

    const localAssetUrls: Record<string, { url: string; mimeType: string; kind: string }> = {};
    const assetEntries = Object.entries(claim.assets);

    assetServer = await startLocalAssetServer(jobTempDir);

    for (let i = 0; i < assetEntries.length; i++) {
      const [assetId, info] = assetEntries[i];
      const fileName = `${assetId}${extFromMime(info.mimeType)}`;
      const localPath = path.join(jobTempDir, fileName);

      const resp = await fetch(info.url, { signal: AbortSignal.timeout(120_000) });
      if (!resp.ok || !resp.body) {
        throw new Error(`Failed to download asset ${assetId}: HTTP ${resp.status}`);
      }
      const hash = crypto.createHash('sha256');
      const writeStream = fs.createWriteStream(localPath);
      const nodeBody = Readable.fromWeb(resp.body as unknown as import('node:stream/web').ReadableStream);
      nodeBody.on('data', (chunk: Buffer) => hash.update(chunk));
      await pipeline(nodeBody, writeStream);

      const actualSha = hash.digest('hex');
      if (info.sha256 && actualSha.toLowerCase() !== info.sha256.toLowerCase()) {
        throw new Error(`Asset ${assetId} SHA-256 mismatch (expected=${info.sha256}, actual=${actualSha})`);
      }

      localAssetUrls[assetId] = {
        url: `${assetServer.baseUrl}/${encodeURIComponent(fileName)}`,
        mimeType: info.mimeType,
        kind: info.kind,
      };
      progress = 0.05 + ((i + 1) / Math.max(1, assetEntries.length)) * 0.1;
    }

    stage = 'rendering';
    progress = 0.15;

    const inputProps = {
      timeline: claim.timeline,
      assetUrls: localAssetUrls,
    };

    const composition = await selectComposition({
      serveUrl: bundleLocation,
      id: claim.templateId,
      inputProps,
      browserExecutable,
    });

    const outMp4 = path.join(jobTempDir, 'output.mp4');
    await renderMedia({
      composition,
      serveUrl: bundleLocation,
      codec: 'h264',
      audioCodec: 'aac',
      outputLocation: outMp4,
      inputProps,
      browserExecutable,
      concurrency: renderConcurrency,
      offthreadVideoCacheSizeInBytes,
      timeoutInMilliseconds: renderFrameTimeoutMs,
      cancelSignal,
      onProgress: ({ progress: p }) => {
        progress = Number((0.15 + p * 0.7).toFixed(3));
      },
    });

    if (leaseLost) {
      throw new Error('Render lease expired or revoked during rendering');
    }

    stage = 'verifying';
    progress = 0.88;
    const verified = await verifyRenderedMp4(outMp4);
    if (verified.width !== 1080 || verified.height !== 1920) {
      throw new Error(`Invalid output resolution: ${verified.width}x${verified.height}`);
    }

    stage = 'uploading';
    progress = 0.92;
    let uploadUrl = claim.outputUploadUrl;
    try {
      const refreshed = await apiPost<RenderHeartbeatResponse>(
        `/internal/render-jobs/${claim.jobId}/heartbeat`,
        {
          workerId,
          leaseToken: claim.leaseToken,
          stage: 'uploading',
          progress: 0.92,
          refreshUrls: true,
        } satisfies RenderHeartbeatRequest,
      );
      if (refreshed.data?.outputUploadUrl) {
        uploadUrl = refreshed.data.outputUploadUrl;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('(409)')) {
        leaseLost = true;
        throw new Error('Render lease expired before upload');
      }
    }

    const outStat = fs.statSync(outMp4);
    const outStream = fs.createReadStream(outMp4);
    const uploadResp = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(outStat.size),
      },
      body: Readable.toWeb(outStream) as unknown as RequestInit['body'],
      duplex: 'half',
    } as RequestInit);
    if (!uploadResp.ok) {
      throw new Error(`Upload failed: HTTP ${uploadResp.status}`);
    }

    await apiPost(`/internal/render-jobs/${claim.jobId}/complete`, {
      workerId,
      leaseToken: claim.leaseToken,
      outputKey: claim.outputKey,
      durationMs: verified.durationMs,
      width: verified.width,
      height: verified.height,
      sizeBytes: verified.sizeBytes,
      videoCodec: verified.videoCodec,
      audioCodec: verified.audioCodec,
      sha256: verified.sha256,
    } satisfies RenderCompleteRequest);

    console.log(
      `[@dh/render-worker] Completed ${claim.jobId} -> ${claim.outputKey} (${verified.width}x${verified.height}, ${verified.durationMs}ms, ${verified.sizeBytes} bytes)`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[@dh/render-worker] Failed ${claim.jobId}:`, message);
    if (!leaseLost) {
      await apiPost(`/internal/render-jobs/${claim.jobId}/fail`, {
        workerId,
        leaseToken: claim.leaseToken,
        stage,
        errorCode: 'RENDER_ERROR',
        errorMessage: message.slice(0, 500),
        retryable: true,
      } satisfies RenderFailRequest).catch(() => {});
    }
  } finally {
    clearInterval(heartbeatTimer);
    if (assetServer) {
      await assetServer.close().catch(() => {});
    }
    fs.rmSync(jobTempDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const browserExecutable = await ensureBrowserOnEDrive(browsersDir);
  const bundleLocation = await ensureTemplateBundle();
  console.log(`[@dh/render-worker] Ready. Polling ${apiBase} every ${pollMs}ms`);

  let running = true;
  const stop = () => {
    running = false;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (running) {
    try {
      const claimRes = await apiPost<RenderClaimResponse>('/internal/render-jobs/claim', {
        workerId,
        supportedTemplates: [
          { templateId: TEMPLATE_ID, templateVersion: TEMPLATE_VERSION },
        ],
      });

      if (claimRes.status === 200 && claimRes.data) {
        await processJob(claimRes.data, bundleLocation, browserExecutable);
        continue;
      }
    } catch (err) {
      console.warn(
        `[@dh/render-worker] Poll error:`,
        err instanceof Error ? err.message : String(err),
      );
    }

    await new Promise((r) => setTimeout(r, pollMs));
  }
}

main().catch((err) => {
  console.error('Fatal worker error:', err);
  process.exit(1);
});
