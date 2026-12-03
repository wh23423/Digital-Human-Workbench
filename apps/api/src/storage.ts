import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import { db } from './db.js';

interface SignedTokenPayload {
  op: 'upload' | 'download';
  key: string;
  exp: number;
  jti?: string;
}

const consumedUploadJtis = new Map<string, number>();

function pruneConsumedJtis(nowSec: number): void {
  for (const [jti, exp] of consumedUploadJtis.entries()) {
    if (exp < nowSec) consumedUploadJtis.delete(jti);
  }
}

function base64UrlEncode(buf: Buffer | string): string {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

export function signStorageToken(
  op: 'upload' | 'download',
  storageKey: string,
  expiresInSec = 900,
): string {
  const payload: SignedTokenPayload = {
    op,
    key: storageKey,
    exp: Math.floor(Date.now() / 1000) + expiresInSec,
    ...(op === 'upload' ? { jti: crypto.randomUUID() } : {}),
  };
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = base64UrlEncode(
    crypto
      .createHmac('sha256', config.storageSigningSecret)
      .update(encoded)
      .digest(),
  );
  return `${encoded}.${sig}`;
}

export function verifyStorageToken(
  token: string,
  expectedOp: 'upload' | 'download',
): SignedTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = base64UrlEncode(
    crypto
      .createHmac('sha256', config.storageSigningSecret)
      .update(encoded)
      .digest(),
  );
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (
    sigBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expectedBuf)
  ) {
    return null;
  }
  try {
    const payload = JSON.parse(base64UrlDecode(encoded).toString('utf8')) as SignedTokenPayload;
    if (payload.op !== expectedOp) return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function removeStorageObjectIfUnreferenced(
  storageKey: string,
  ignoreAssetId?: string,
): boolean {
  const row = ignoreAssetId
    ? (db
        .prepare(
          `SELECT COUNT(*) AS n FROM assets WHERE storage_key = ? AND id != ?`,
        )
        .get(storageKey, ignoreAssetId) as { n: number } | undefined)
    : (db
        .prepare(`SELECT COUNT(*) AS n FROM assets WHERE storage_key = ?`)
        .get(storageKey) as { n: number } | undefined);
  if (Number(row?.n || 0) > 0) return false;
  try {
    const absPath = resolveStoragePath(storageKey);
    if (fs.existsSync(absPath)) fs.rmSync(absPath, { force: true });
  } catch {
    return false;
  }
  return true;
}

export function resolveStoragePath(storageKey: string): string {
  const normalized = storageKey.replace(/^\/+/, '').replace(/\.\./g, '');
  const full = path.resolve(config.storageDir, normalized);
  const root = path.resolve(config.storageDir);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error('Invalid storage key');
  }
  return full;
}

export function createUploadUrl(storageKey: string, expiresInSec = 900): string {
  const token = signStorageToken('upload', storageKey, expiresInSec);
  return `${config.publicApiBase}/storage/upload/${token}`;
}

export function createDownloadUrl(storageKey: string, expiresInSec = 900): string {
  const token = signStorageToken('download', storageKey, expiresInSec);
  return `${config.publicApiBase}/storage/download/${token}`;
}

function guessMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.mp4':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.mov':
      return 'video/quicktime';
    case '.wav':
      return 'audio/wav';
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
      return 'audio/mp4';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    default:
      return 'application/octet-stream';
  }
}

export const storageRouter: express.Router = express.Router();

storageRouter.put('/upload/:token', (req, res) => {
  const payload = verifyStorageToken(req.params.token, 'upload');
  if (!payload) {
    res.status(403).json({ error: 'Invalid or expired upload token' });
    return;
  }

  const readyAsset = db
    .prepare(`SELECT id FROM assets WHERE storage_key = ? AND status = 'ready' LIMIT 1`)
    .get(payload.key) as { id: string } | undefined;
  if (readyAsset) {
    res.status(409).json({
      code: 'ASSET_ALREADY_READY',
      error: '素材已入库，不能再用旧的上传地址覆盖文件。',
    });
    return;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  pruneConsumedJtis(nowSec);
  const tokenKey = payload.jti || req.params.token;
  if (consumedUploadJtis.has(tokenKey)) {
    res.status(409).json({
      code: 'UPLOAD_TOKEN_REUSED',
      error: 'Upload token has already been used',
    });
    return;
  }

  const maxBytes = config.maxUploadBytes;
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    res.status(413).json({
      code: 'PAYLOAD_TOO_LARGE',
      error: `Upload exceeds maximum allowed size (${maxBytes} bytes)`,
    });
    return;
  }

  // Reserve token immediately to prevent concurrent replay
  consumedUploadJtis.set(tokenKey, payload.exp);

  const destPath = resolveStoragePath(payload.key);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tempPath = `${destPath}.${crypto.randomUUID().slice(0, 8)}.part`;

  const hash = crypto.createHash('sha256');
  let sizeBytes = 0;
  let aborted = false;
  const writeStream = fs.createWriteStream(tempPath);

  const cleanupPartial = () => {
    if (aborted) return;
    aborted = true;
    writeStream.destroy();
    try {
      if (fs.existsSync(tempPath)) {
        fs.rmSync(tempPath, { force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  };

  const failUpload = () => {
    cleanupPartial();
    // R-02: a failed or aborted PUT must not burn the one-time token
    consumedUploadJtis.delete(tokenKey);
  };

  req.on('aborted', failUpload);
  req.on('error', failUpload);

  req.on('data', (chunk: Buffer) => {
    if (aborted) return;
    sizeBytes += chunk.length;
    if (sizeBytes > maxBytes) {
      cleanupPartial();
      req.unpipe(writeStream);
      req.resume();
      consumedUploadJtis.delete(tokenKey);
      if (!res.headersSent) {
        res.status(413).json({
          code: 'PAYLOAD_TOO_LARGE',
          error: `上传超过允许的最大体积（${maxBytes} 字节）`,
        });
      }
      return;
    }
    hash.update(chunk);
  });

  req.pipe(writeStream);

  writeStream.on('finish', () => {
    if (aborted || res.headersSent) {
      consumedUploadJtis.delete(tokenKey);
      return;
    }
    try {
      fs.renameSync(tempPath, destPath);
    } catch (err) {
      cleanupPartial();
      consumedUploadJtis.delete(tokenKey);
      res.status(500).json({
        error: err instanceof Error ? err.message : '上传收尾失败，请重试',
      });
      return;
    }
    res.status(200).json({
      storageKey: payload.key,
      sizeBytes,
      sha256: hash.digest('hex'),
    });
  });

  writeStream.on('error', (err) => {
    cleanupPartial();
    consumedUploadJtis.delete(tokenKey);
    if (res.headersSent) return;
    res.status(500).json({ error: err.message });
  });
});

function sanitizeDownloadFilename(raw: string | undefined, fallbackPath: string): string {
  const realExt = path.extname(fallbackPath).toLowerCase() || '.bin';
  const fallbackBase = path.basename(fallbackPath);
  if (!raw || !raw.trim()) return fallbackBase;
  const cleaned = raw
    .replace(/[\r\n]/g, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim();
  if (!cleaned) return fallbackBase;
  const hasRealExt = cleaned.toLowerCase().endsWith(realExt);
  return hasRealExt ? cleaned : `${cleaned.replace(/\.[^.]+$/, '')}${realExt}`;
}

function buildContentDisposition(mode: 'inline' | 'attachment', filename: string): string {
  const ext = path.extname(filename) || '.bin';
  const asciiFallback =
    filename
      .replace(/[^\x20-\x7E]/g, '_')
      .replace(/["\\]/g, '_')
      .replace(/^_+$/, '') || `download${ext}`;
  const safeAscii = asciiFallback.toLowerCase().endsWith(ext.toLowerCase())
    ? asciiFallback
    : `download${ext}`;
  const encoded = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${mode}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

storageRouter.get('/download/:token', (req, res) => {
  const payload = verifyStorageToken(req.params.token, 'download');
  if (!payload) {
    res.status(403).json({ error: 'Invalid or expired download token' });
    return;
  }

  const filePath = resolveStoragePath(payload.key);
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Object not found' });
    return;
  }

  const stat = fs.statSync(filePath);
  const total = stat.size;
  const contentType = guessMimeType(filePath);
  const rangeHeader = req.headers.range;
  const forceDownload = req.query.download === '1' || req.query.download === 'true';
  const requestedName =
    typeof req.query.filename === 'string' ? req.query.filename : undefined;
  const downloadName = sanitizeDownloadFilename(requestedName, filePath);

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  res.setHeader(
    'Content-Disposition',
    buildContentDisposition(forceDownload ? 'attachment' : 'inline', downloadName),
  );
  res.setHeader('Cache-Control', 'private, max-age=60');

  const streamFile = (opts?: { start: number; end: number }) => {
    const stream = opts ? fs.createReadStream(filePath, opts) : fs.createReadStream(filePath);
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(404).json({ error: 'Object unavailable' });
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  };

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || (!match[1] && !match[2]) || total === 0) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      return;
    }
    let start: number;
    let end: number;
    if (!match[1]) {
      // Suffix byte range: bytes=-N
      const suffixLen = Number(match[2]);
      if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', String(end - start + 1));
    streamFile({ start, end });
    return;
  }

  res.status(200);
  res.setHeader('Content-Length', String(total));
  streamFile();
});
