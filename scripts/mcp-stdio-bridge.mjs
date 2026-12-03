#!/usr/bin/env node
/**
 * Stdio <-> Streamable HTTP MCP bridge for Digital Human Workbench.
 * Useful for MCP clients (including Codex CLI / IDE) that prefer stdio transport
 * over direct Streamable HTTP (`url = "http://127.0.0.1:3001/mcp"`).
 *
 * Usage:
 *   node scripts/mcp-stdio-bridge.mjs
 *   WORKBENCH_MCP_URL=http://127.0.0.1:3001/mcp node scripts/mcp-stdio-bridge.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function resolveAuthToken() {
  if (process.env.WORKBENCH_AUTH_TOKEN?.trim()) return process.env.WORKBENCH_AUTH_TOKEN.trim();
  if (process.env.API_AUTH_TOKEN?.trim()) return process.env.API_AUTH_TOKEN.trim();
  const runtimeRoot = process.env.RUNTIME_ROOT || path.join(repoRoot, 'runtime');
  const secretsPath = path.join(runtimeRoot, 'data', '.secrets.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    if (typeof parsed?.apiAuthToken === 'string') return parsed.apiAuthToken.trim();
  } catch {
    // ignore
  }
  return '';
}

const authToken = resolveAuthToken();

const endpointUrl = (
  process.env.WORKBENCH_MCP_URL ||
  process.env.PUBLIC_API_BASE?.replace(/\/+$/, '').concat('/mcp') ||
  'http://127.0.0.1:3001/mcp'
).trim();

let sessionId = null;

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

function writeMessage(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let queue = Promise.resolve();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  queue = queue.then(async () => {
    let payload;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON on stdin' },
      });
      return;
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }

    try {
      const resp = await fetch(endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      const nextSession = resp.headers.get('mcp-session-id');
      if (nextSession) {
        sessionId = nextSession;
      }

      if (resp.status === 202 || resp.status === 204) {
        return;
      }

      const contentType = resp.headers.get('content-type') || '';
      const rawText = await resp.text();
      if (!rawText.trim()) return;

      if (contentType.includes('text/event-stream')) {
        for (const chunk of rawText.split(/\r?\n/)) {
          const dataLine = chunk.trim();
          if (dataLine.startsWith('data:')) {
            const jsonStr = dataLine.slice(5).trim();
            if (jsonStr) {
              process.stdout.write(`${jsonStr}\n`);
            }
          }
        }
        return;
      }

      const parsed = JSON.parse(rawText);
      writeMessage(parsed);
    } catch (err) {
      const isNotification =
        !Array.isArray(payload) && payload && payload.id === undefined;
      if (!isNotification) {
        writeMessage({
          jsonrpc: '2.0',
          id: Array.isArray(payload) ? null : (payload?.id ?? null),
          error: {
            code: -32000,
            message: `Workbench MCP endpoint (${endpointUrl}) unreachable: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
        });
      }
    }
  });
});

rl.on('close', () => {
  queue.finally(() => process.exit(0));
});
