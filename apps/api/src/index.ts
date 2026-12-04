import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { computeInstanceId, config } from './config.js';
import './db.js';
import { startMetricsCollector } from './metrics.js';
import { agentMcpApiRouter, mcpRouter } from './mcp/server.js';
import { avatarProfilesRouter } from './routes/avatar-profiles.js';
import { breezeCloudRouter } from './routes/breeze-cloud.js';
import { heygenRouter } from './routes/heygen.js';
import { internalRouter, isWorkerOnline } from './routes/internal.js';
import { kaikouRouter } from './routes/kaikou.js';
import { workbenchRouter } from './routes/workbench.js';
import { storageRouter } from './storage.js';
import { isMediaToolchainAvailable } from './media.js';
import { toPublicError } from './public-error.js';
import { buildAllowedCorsOrigins, safeTokenEqual } from './security.js';

function extractAuthToken(req: express.Request): string | null {
  const authHeader = req.header('authorization');
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, '').trim();
  }
  const customHeader = req.header('x-workbench-token');
  if (customHeader) return customHeader.trim();
  // EventSource cannot attach custom headers; allow query token on SSE stream only
  if (
    req.method === 'GET' &&
    req.path === '/system/metrics/stream' &&
    typeof req.query.token === 'string'
  ) {
    return req.query.token.trim();
  }
  return null;
}

function requireLocalAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  if (config.disableLocalAuth || req.method === 'OPTIONS') {
    next();
    return;
  }
  const token = extractAuthToken(req);
  if (!safeTokenEqual(token, config.apiAuthToken)) {
    res.status(401).json({
      code: 'UNAUTHORIZED',
      error: 'Missing or invalid local authentication token',
    });
    return;
  }
  next();
}

function isPrivateLanHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  const m = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return /^(fc|fd)[0-9a-f:]+$/i.test(host);
}

function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return true;
  // Handle IPv6 bracketed host e.g. [::1]:3001
  let hostname = trimmed;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return false;
    hostname = trimmed.slice(0, closeIdx + 1);
  } else {
    hostname = trimmed.split(':')[0] || '';
  }
  const extra = (process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const allowedHosts = new Set([
    'localhost',
    '127.0.0.1',
    '[::1]',
    '::1',
    config.apiHost.toLowerCase(),
    ...extra,
  ]);
  if (allowedHosts.has(hostname)) return true;
  const allowLan =
    process.env.ALLOW_LAN_HOSTS === 'true' ||
    config.apiHost === '0.0.0.0' ||
    config.apiHost === '::';
  return allowLan && isPrivateLanHostname(hostname);
}

export function createApp(): express.Express {
  const app = express();
  const allowedOrigins = buildAllowedCorsOrigins(
    config.apiPort,
    config.corsAllowedOrigins,
  );

  // B-01: Block DNS rebinding attacks via untrusted Host headers
  app.use((req, res, next) => {
    if (!isAllowedHostHeader(req.header('host'))) {
      res.status(403).json({
        code: 'HOST_FORBIDDEN',
        error: `Host 不在允许列表。请使用 http://127.0.0.1:${config.apiPort} 访问；局域网或远程渲染进程请设置 ALLOWED_HOSTS 或 ALLOW_LAN_HOSTS=true。`,
      });
      return;
    }
    next();
  });

  app.use((req, res, next) => {
    const origin = req.header('origin');
    if (origin && !allowedOrigins.has(origin.replace(/\/+$/, ''))) {
      res.status(403).json({
        code: 'CORS_ORIGIN_FORBIDDEN',
        error: `Origin "${origin}" is not allowed`,
      });
      return;
    }
    next();
  });

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) {
          callback(null, true);
          return;
        }
        callback(null, allowedOrigins.has(origin.replace(/\/+$/, '')));
      },
      exposedHeaders: ['Mcp-Session-Id', 'MCP-Protocol-Version'],
    }),
  );
  app.use(express.json({ limit: '10mb' }));

  const instanceId = computeInstanceId();

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      version: '1.0.5',
      instanceId,
      workerOnline: isWorkerOnline(),
      ffmpegAvailable: isMediaToolchainAvailable(),
    });
  });

  app.use('/storage', storageRouter);
  app.use('/mcp', requireLocalAuth, mcpRouter);
  app.use('/api/heygen', requireLocalAuth, heygenRouter);
  app.use('/api/breeze-cloud', requireLocalAuth, breezeCloudRouter);
  app.use('/api/avatar-profiles', requireLocalAuth, avatarProfilesRouter);
  app.use('/api/kaikou', requireLocalAuth, kaikouRouter);
  app.use('/api', requireLocalAuth, agentMcpApiRouter);
  app.use('/api', requireLocalAuth, workbenchRouter);
  app.use('/api', (_req, res) => {
    res.status(404).json({ code: 'NOT_FOUND', error: 'Not found' });
  });
  app.use('/internal', internalRouter);
  app.use('/internal', (_req, res) => {
    res.status(404).json({ code: 'NOT_FOUND', error: 'Not found' });
  });

  const webDistDir = path.join(config.repoRoot, 'apps/web/dist');
  const serveIndexWithToken = (_req: express.Request, res: express.Response) => {
    const indexPath = path.join(webDistDir, 'index.html');
    const html = fs.readFileSync(indexPath, 'utf8');
    const tokenScript = `<script>window.__DHW_TOKEN__=${JSON.stringify(config.apiAuthToken)};</script>`;
    const injected = html.includes('</head>')
      ? html.replace('</head>', `${tokenScript}</head>`)
      : `${tokenScript}${html}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(injected);
  };
  if (fs.existsSync(webDistDir)) {
    app.get('/', serveIndexWithToken);
    app.use(express.static(webDistDir, { index: false }));
    app.get('*', (req, res, next) => {
      if (
        req.path.startsWith('/api') ||
        req.path.startsWith('/mcp') ||
        req.path.startsWith('/internal') ||
        req.path.startsWith('/storage')
      ) {
        next();
        return;
      }
      serveIndexWithToken(req, res);
    });
  }

  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (res.headersSent) return;
      const pub = toPublicError(err);
      if (pub.code === 'DATABASE_ERROR') {
        res.status(500).json({ code: pub.code, error: pub.error });
        return;
      }
      const errObj = err as {
        status?: number;
        statusCode?: number;
        type?: string;
        message?: string;
      };
      if (errObj?.type === 'entity.too.large') {
        res.status(413).json({
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Request payload exceeds maximum allowed size',
        });
        return;
      }
      if (errObj?.type === 'entity.parse.failed' || (err instanceof SyntaxError && errObj?.status === 400)) {
        res.status(400).json({
          code: 'INVALID_JSON',
          error: 'Malformed JSON request body',
        });
        return;
      }
      const status =
        typeof errObj?.status === 'number'
          ? errObj.status
          : typeof errObj?.statusCode === 'number'
            ? errObj.statusCode
            : 500;
      if (status >= 400 && status < 500) {
        res.status(status).json({
          code: 'BAD_REQUEST',
          error: errObj?.message || 'Bad request',
        });
        return;
      }
      console.error('[@dh/api] Unhandled error:', err);
      res.status(500).json({
        code: 'INTERNAL_SERVER_ERROR',
        error: 'Internal server error',
      });
    },
  );

  return app;
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isEntrypoint) {
  const app = createApp();
  startMetricsCollector();
  app.listen(config.apiPort, config.apiHost, () => {
    console.log(
      `[@dh/api] listening on http://${config.apiHost}:${config.apiPort} (runtime=${config.runtimeRoot})`,
    );
  });
}
