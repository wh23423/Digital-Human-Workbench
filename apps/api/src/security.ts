import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface LocalSecrets {
  apiAuthToken: string;
  workerToken: string;
  storageSigningSecret: string;
  masterKey: string;
}

const SECRETS_FILENAME = '.secrets.json';
const ENC_PREFIX = 'enc:v1:';

function randomHex(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function loadOrCreateLocalSecrets(dataDir: string): LocalSecrets {
  fs.mkdirSync(dataDir, { recursive: true });
  const secretsPath = path.join(dataDir, SECRETS_FILENAME);
  let existing: Partial<LocalSecrets> = {};

  if (fs.existsSync(secretsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8')) as Partial<LocalSecrets>;
      if (parsed && typeof parsed === 'object') {
        existing = parsed;
      }
    } catch {
      existing = {};
    }
  }

  let dirty = false;
  const secrets: LocalSecrets = {
    apiAuthToken:
      typeof existing.apiAuthToken === 'string' && existing.apiAuthToken.length >= 32
        ? existing.apiAuthToken
        : ((dirty = true), randomHex(32)),
    workerToken:
      typeof existing.workerToken === 'string' && existing.workerToken.length >= 32
        ? existing.workerToken
        : ((dirty = true), randomHex(32)),
    storageSigningSecret:
      typeof existing.storageSigningSecret === 'string' &&
      existing.storageSigningSecret.length >= 32
        ? existing.storageSigningSecret
        : ((dirty = true), randomHex(32)),
    masterKey:
      typeof existing.masterKey === 'string' && existing.masterKey.length === 64
        ? existing.masterKey
        : ((dirty = true), randomHex(32)),
  };

  if (dirty || !fs.existsSync(secretsPath)) {
    fs.writeFileSync(secretsPath, `${JSON.stringify(secrets, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  return secrets;
}

export function safeTokenEqual(provided: string | undefined | null, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function encryptSecret(plaintext: string, masterKeyHex: string): string {
  const trimmed = plaintext.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith(ENC_PREFIX)) return trimmed;
  const key = Buffer.from(masterKeyHex, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptSecret(stored: string | undefined | null, masterKeyHex: string): string {
  const trimmed = (stored || '').trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith(ENC_PREFIX)) {
    // Legacy plaintext value in SQLite — return as-is until next save re-encrypts
    return trimmed;
  }
  const rest = trimmed.slice(ENC_PREFIX.length);
  const parts = rest.split(':');
  if (parts.length !== 3) return '';
  try {
    const key = Buffer.from(masterKeyHex, 'hex');
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const ciphertext = Buffer.from(parts[2], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function validateProviderBaseUrlStrict(
  rawUrl: string,
  opts: {
    allowedHosts: readonly string[];
    allowCustom?: boolean;
    providerName: string;
  },
): { ok: true; normalized: string } | { ok: false; message: string } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: false, message: `${opts.providerName} baseUrl cannot be empty` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: `Invalid ${opts.providerName} baseUrl format` };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      message: `${opts.providerName} baseUrl must not contain embedded credentials`,
    };
  }

  if (opts.allowCustom) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        ok: false,
        message: `${opts.providerName} baseUrl must use http: or https: protocol`,
      };
    }
    return { ok: true, normalized: trimmed };
  }

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      message: `${opts.providerName} baseUrl must use https:// (allowed hosts: ${opts.allowedHosts.join(', ')})`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const allowed = opts.allowedHosts.some(
    (h) => host === h.toLowerCase() || host.endsWith(`.${h.toLowerCase()}`),
  );
  if (!allowed) {
    return {
      ok: false,
      message: `${opts.providerName} baseUrl host "${host}" is not in the official allowlist (${opts.allowedHosts.join(', ')}). Set ALLOW_CUSTOM_PROVIDER_URLS=true to override.`,
    };
  }

  return { ok: true, normalized: trimmed };
}

export function buildAllowedCorsOrigins(apiPort: number, extraCsv?: string): Set<string> {
  const origins = new Set<string>([
    `http://127.0.0.1:${apiPort}`,
    `http://localhost:${apiPort}`,
    'http://127.0.0.1:5173',
    'http://localhost:5173',
    'http://tauri.localhost',
    'https://tauri.localhost',
  ]);
  if (extraCsv) {
    for (const entry of extraCsv.split(',')) {
      const cleaned = entry.trim().replace(/\/+$/, '');
      if (cleaned) origins.add(cleaned);
    }
  }
  return origins;
}
