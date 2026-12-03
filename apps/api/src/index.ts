import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { config } from './config.js';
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

export function createApp(): express.Express {
  const app = express();
  app.use(
    cors({
      exposedHeaders: ['Mcp-Session-Id', 'MCP-Protocol-Version'],
    }),
  );
  app.use(express.json({ limit: '10mb' }));

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      workerOnline: isWorkerOnline(),
      runtimeRoot: config.runtimeRoot,
      storageDir: config.storageDir,
      dataDir: config.dataDir,
    });
  });

  app.use('/storage', storageRouter);
  app.use('/mcp', mcpRouter);
  app.use('/api/heygen', heygenRouter);
  app.use('/api/breeze-cloud', breezeCloudRouter);
  app.use('/api/avatar-profiles', avatarProfilesRouter);
  app.use('/api/kaikou', kaikouRouter);
  app.use('/api', agentMcpApiRouter);
  app.use('/api', workbenchRouter);
  app.use('/internal', internalRouter);

  const webDistDir = path.join(config.repoRoot, 'apps/web/dist');
  if (fs.existsSync(webDistDir)) {
    app.use(express.static(webDistDir));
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
      res.sendFile(path.join(webDistDir, 'index.html'));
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
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg || 'Internal server error' });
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
