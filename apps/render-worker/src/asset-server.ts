import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

function guessMime(filePath: string): string {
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

export async function startLocalAssetServer(rootDir: string): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const resolvedRoot = path.resolve(rootDir);

  const server = http.createServer((req, res) => {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent((req.url || '/').split('?')[0]);
    } catch {
      res.writeHead(400);
      res.end('Malformed URL');
      return;
    }

    const reqPath = decodedPath.replace(/^\/+/, '');
    const filePath = path.resolve(resolvedRoot, reqPath);
    const rootWithSep = resolvedRoot.endsWith(path.sep)
      ? resolvedRoot
      : `${resolvedRoot}${path.sep}`;
    const isInsideRoot =
      process.platform === 'win32'
        ? filePath.toLowerCase().startsWith(rootWithSep.toLowerCase())
        : filePath.startsWith(rootWithSep);

    if (!isInsideRoot || !fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not a file');
      return;
    }

    const total = stat.size;
    const mime = guessMime(filePath);
    const range = req.headers.range;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mime);

    const streamFile = (opts?: { start: number; end: number }) => {
      const stream = opts ? fs.createReadStream(filePath, opts) : fs.createReadStream(filePath);
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(404);
          res.end('File unavailable');
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
    };

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match || (!match[1] && !match[2]) || total === 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      let start: number;
      let end: number;
      if (!match[1]) {
        const suffixLen = Number(match[2]);
        if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        start = Math.max(0, total - suffixLen);
        end = total - 1;
      } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(end - start + 1),
      });
      streamFile({ start, end });
      return;
    }

    res.writeHead(200, { 'Content-Length': String(total) });
    streamFile();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local asset server');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
