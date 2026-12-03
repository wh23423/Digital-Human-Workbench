import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BreezeCloudAuthStatus,
  BreezeCloudBalanceSummary,
  BreezeCloudClonePreviewResponse,
  BreezeCloudConfigView,
  BreezeCloudDesignPreviewResponse,
  BreezeCloudEntitlements,
  BreezeCloudKeyInfo,
  BreezeCloudModelId,
  BreezeCloudPreflightResponse,
  BreezeCloudStatusResponse,
  BreezeCloudTopupItem,
  BreezeCloudUsageSpec,
  BreezeCloudVoice,
  BreezeCloudVoiceListResponse,
} from '@dh/shared';
import { config } from '../config.js';
import { db } from '../db.js';
import {
  decryptSecret,
  encryptSecret,
  validateProviderBaseUrlStrict,
} from '../security.js';

const BREEZE_ALLOWED_HOSTS = ['api.breeze.blue'] as const;

const PROVIDER_ID = 'breeze-cloud';
const DEFAULT_BASE_URL = 'https://api.breeze.blue';
const DEFAULT_MODEL: BreezeCloudModelId = 'breeze-tts-2';
const VOICE_CACHE_TTL_MS = 60_000;

export const BREEZE_CLOUD_USAGE_SPEC: BreezeCloudUsageSpec = {
  apiVersion: 'v1',
  authHeader: 'xi-api-key',
  baseUrl: DEFAULT_BASE_URL,
  docsUrl: 'https://docs.breezeblue.ai',
  apiKeySettingsUrl: 'https://breezeblue.ai/zh/app/developer/api-keys',
  voiceLibraryUrl: 'https://breezeblue.ai/zh/app/voice-library',
  usageDashboardUrl: 'https://breezeblue.ai/zh/app/developer/usage',
  maxCharsPerRequest: 1000,
  billingRule:
    '按加权字符数计费：中日韩字符 (CJK) = 2 单位，英文/数字/标点/空格 = 1 单位；10 计费单位 = 1 积分。Web Studio 与开发者 API 共享同一积分池。',
  topupRule: '充值参考：$3 = 10,000 积分（$5 起充 ≈ 16,667 积分）；保存克隆/设计音色占用账户音色槽位。',
  models: [
    {
      modelId: 'breeze-tts-2',
      label: 'Breeze TTS 2 (中英旗舰)',
      description: '中英双语高表现力模型，支持导演指令、词级时间戳与副语言标签。',
    },
    {
      modelId: 'breeze-tts-2-multilingual',
      label: 'Breeze TTS 2 Multilingual (51 语种)',
      description: '支持 51 种语言与 34 种共享副语言音频标签的多语种模型。',
    },
  ],
};

export class BreezeCloudApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly requestId?: string;
  readonly retryAfterSec?: number;

  constructor(
    message: string,
    opts: {
      statusCode: number;
      code: string;
      requestId?: string;
      retryAfterSec?: number;
    },
  ) {
    super(message);
    this.name = 'BreezeCloudApiError';
    this.statusCode = opts.statusCode;
    this.code = opts.code;
    this.requestId = opts.requestId;
    this.retryAfterSec = opts.retryAfterSec;
  }
}

interface ProviderConfigRow {
  provider: string;
  api_key: string;
  base_url: string;
  default_model: string;
  default_resolution: string;
  updated_at: string;
}

interface EffectiveBreezeCloudConfig {
  apiKey: string;
  source: 'database' | 'env' | 'none';
  baseUrl: string;
  defaultModel: BreezeCloudModelId;
  defaultVoiceId: string;
  updatedAt?: string;
}

interface ParsedBreezeError {
  code: string;
  message: string;
  requestId?: string;
  retryAfterSec?: number;
}

interface EndpointQueryResult {
  ok: boolean;
  status: number;
  requestId?: string;
  data?: unknown;
  error?: ParsedBreezeError;
  networkError?: string;
}

const voiceListCache = new Map<
  string,
  { expiresAt: number; data: BreezeCloudVoiceListResponse }
>();

export function invalidateBreezeCloudVoiceCache(): void {
  voiceListCache.clear();
}

function normalizeModelId(model?: string | null): BreezeCloudModelId {
  return model === 'breeze-tts-2-multilingual'
    ? 'breeze-tts-2-multilingual'
    : 'breeze-tts-2';
}

function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}****`;
  }
  return `${trimmed.slice(0, 6)}****${trimmed.slice(-4)}`;
}

export function validateBreezeCloudApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new BreezeCloudApiError('Breeze 云端 API Key 不能为空', {
      statusCode: 400,
      code: 'invalid_api_key_format',
    });
  }
  if (/[\s\r\n\t]/.test(trimmed) || /[^\x21-\x7E]/.test(trimmed)) {
    throw new BreezeCloudApiError(
      'Breeze 云端 API Key 格式非法（只能包含可见 ASCII 字符且不能含空格或换行）',
      {
        statusCode: 400,
        code: 'invalid_api_key_format',
      },
    );
  }
  return trimmed;
}

export function validateBreezeCloudBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return DEFAULT_BASE_URL;
  if (/brz_/i.test(trimmed)) {
    throw new BreezeCloudApiError(
      'API Base URL 中似乎误粘贴了 brz_ 密钥，请将其保持为 https://api.breeze.blue，并将密钥填在上方「Breeze API Key」输入框中。',
      {
        statusCode: 400,
        code: 'invalid_base_url',
      },
    );
  }
  const res = validateProviderBaseUrlStrict(trimmed, {
    allowedHosts: BREEZE_ALLOWED_HOSTS,
    allowCustom: config.allowCustomProviderUrls,
    providerName: 'Breeze Cloud',
  });
  if (!res.ok) {
    throw new BreezeCloudApiError(res.message, {
      statusCode: 400,
      code: 'invalid_base_url',
    });
  }
  return res.normalized.replace(/\/v1$/i, '');
}

function getEffectiveBreezeCloudConfig(): EffectiveBreezeCloudConfig {
  const row = db
    .prepare('SELECT * FROM provider_configs WHERE provider = ?')
    .get(PROVIDER_ID) as ProviderConfigRow | undefined;

  const dbKey = decryptSecret(row?.api_key, config.secretMasterKey);
  const envKey = config.breezeApiKey.trim();
  const apiKey = dbKey || envKey;
  const source: 'database' | 'env' | 'none' = dbKey
    ? 'database'
    : envKey
      ? 'env'
      : 'none';

  const rawBaseUrl = row?.base_url?.trim() || config.breezeApiBase || DEFAULT_BASE_URL;
  const baseUrl = rawBaseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
  const defaultModel = normalizeModelId(row?.default_model);
  // Reuse default_resolution column to persist defaultVoiceId cleanly without schema breakage
  const rawVoice = row?.default_resolution?.trim() || '';
  const defaultVoiceId = rawVoice === '1080p' ? '' : rawVoice;

  return {
    apiKey,
    source,
    baseUrl,
    defaultModel,
    defaultVoiceId,
    updatedAt: row?.updated_at,
  };
}

export function hasEffectiveBreezeCloudKey(): boolean {
  return Boolean(getEffectiveBreezeCloudConfig().apiKey);
}

export function getBreezeCloudConfig(): BreezeCloudConfigView {
  const eff = getEffectiveBreezeCloudConfig();
  return {
    configured: Boolean(eff.apiKey),
    source: eff.source,
    maskedApiKey: maskApiKey(eff.apiKey),
    baseUrl: eff.baseUrl,
    defaultModel: eff.defaultModel,
    defaultVoiceId: eff.defaultVoiceId,
    ...(eff.updatedAt ? { updatedAt: eff.updatedAt } : {}),
  };
}

export function saveBreezeCloudConfig(input: {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: BreezeCloudModelId;
  defaultVoiceId?: string;
}): BreezeCloudConfigView {
  const existing = db
    .prepare('SELECT * FROM provider_configs WHERE provider = ?')
    .get(PROVIDER_ID) as ProviderConfigRow | undefined;

  const nextApiKey =
    input.apiKey !== undefined
      ? validateBreezeCloudApiKey(input.apiKey)
      : decryptSecret(existing?.api_key, config.secretMasterKey);
  const encryptedApiKey = nextApiKey
    ? encryptSecret(nextApiKey, config.secretMasterKey)
    : '';

  const nextBaseUrl =
    input.baseUrl !== undefined
      ? validateBreezeCloudBaseUrl(input.baseUrl)
      : existing?.base_url?.trim() || config.breezeApiBase || DEFAULT_BASE_URL;

  const nextModel =
    input.defaultModel !== undefined
      ? normalizeModelId(input.defaultModel)
      : normalizeModelId(existing?.default_model);

  const prevVoice =
    existing?.default_resolution && existing.default_resolution !== '1080p'
      ? existing.default_resolution.trim()
      : '';
  const nextVoiceId =
    input.defaultVoiceId !== undefined ? input.defaultVoiceId.trim() : prevVoice;

  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO provider_configs (
      provider, api_key, base_url, default_model, default_resolution, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET
      api_key = excluded.api_key,
      base_url = excluded.base_url,
      default_model = excluded.default_model,
      default_resolution = excluded.default_resolution,
      updated_at = excluded.updated_at`,
  ).run(PROVIDER_ID, encryptedApiKey, nextBaseUrl, nextModel, nextVoiceId, now);

  invalidateBreezeCloudVoiceCache();
  return getBreezeCloudConfig();
}

export function clearBreezeCloudConfig(): BreezeCloudConfigView {
  db.prepare('DELETE FROM provider_configs WHERE provider = ?').run(PROVIDER_ID);
  invalidateBreezeCloudVoiceCache();
  return getBreezeCloudConfig();
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return undefined;
  return val as Record<string, unknown>;
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseRetryAfterHeader(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec >= 0) return sec;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

async function parseBreezeErrorResponse(resp: Response): Promise<ParsedBreezeError> {
  const headerReqId =
    resp.headers.get('x-request-id') ||
    resp.headers.get('x-breeze-request-id') ||
    undefined;
  const retryAfterSec = parseRetryAfterHeader(resp.headers.get('retry-after'));
  const rawText = await resp.text().catch(() => '');
  if (rawText) {
    try {
      const json = asRecord(JSON.parse(rawText));
      if (json) {
        const code =
          typeof json.code === 'string' && json.code.trim()
            ? json.code.trim()
            : `http_${resp.status}`;
        const detail =
          (typeof json.detail === 'string' && json.detail.trim()) ||
          (typeof json.error === 'string' && json.error.trim()) ||
          (typeof json.message === 'string' && json.message.trim()) ||
          `HTTP ${resp.status}`;
        const reqId =
          (typeof json.request_id === 'string' && json.request_id.trim()) ||
          headerReqId;
        return {
          code,
          message: detail,
          requestId: reqId,
          retryAfterSec,
        };
      }
    } catch {
      // non-JSON error body
    }
  }
  return {
    code: `http_${resp.status}`,
    message: rawText.trim().slice(0, 300) || `Breeze Cloud HTTP ${resp.status}`,
    requestId: headerReqId,
    retryAfterSec,
  };
}

async function fetchBreezeJson(
  url: string,
  apiKey: string,
  init: RequestInit = {},
  timeoutMs = Math.min(20_000, config.breezeCloudTimeoutMs),
): Promise<EndpointQueryResult> {
  const method = (init.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? 3 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const headers = new Headers(init.headers);
      headers.set('xi-api-key', apiKey);
      if (!headers.has('Accept')) {
        headers.set('Accept', 'application/json');
      }
      const resp = await fetch(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const headerReqId =
        resp.headers.get('x-request-id') ||
        resp.headers.get('x-breeze-request-id') ||
        undefined;
      if (!resp.ok) {
        const err = await parseBreezeErrorResponse(resp);
        const shouldRetryHttp =
          method === 'GET' &&
          attempt < maxAttempts &&
          (resp.status === 429 || (resp.status >= 500 && resp.status < 600));
        if (shouldRetryHttp) {
          const retryDelayMs =
            resp.status === 429 && err.retryAfterSec
              ? Math.min(err.retryAfterSec * 1000, 5000)
              : attempt * 400;
          await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        return {
          ok: false,
          status: resp.status,
          requestId: err.requestId || headerReqId,
          error: err,
        };
      }

      const text = await resp.text();
      if (!text.trim()) {
        return { ok: true, status: resp.status, requestId: headerReqId, data: {} };
      }
      try {
        const parsed: unknown = JSON.parse(text);
        return {
          ok: true,
          status: resp.status,
          requestId: headerReqId,
          data: parsed,
        };
      } catch {
        return {
          ok: false,
          status: resp.status,
          requestId: headerReqId,
          error: {
            code: 'malformed_json',
            message: 'Breeze 云端返回了无法解析的 JSON 响应',
            requestId: headerReqId,
          },
        };
      }
    } catch (err) {
      const baseMsg = err instanceof Error ? err.message : String(err);
      const causeObj =
        err && typeof err === 'object' && 'cause' in err
          ? (err as { cause?: { code?: string; message?: string } }).cause
          : undefined;
      const causeTag = causeObj?.code || causeObj?.message;
      const fullMsg = causeTag ? `${baseMsg} (${causeTag})` : baseMsg;
      const isTransient =
        attempt < maxAttempts &&
        /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_SOCKET|socket/i.test(fullMsg);
      if (isTransient) {
        await new Promise((r) => setTimeout(r, attempt * 350));
        continue;
      }
      return {
        ok: false,
        status: 0,
        networkError: fullMsg,
      };
    }
  }

  return {
    ok: false,
    status: 0,
    networkError: 'Breeze 云端网络请求失败',
  };
}

function parseCurrentApiKey(payload: unknown): BreezeCloudKeyInfo | null {
  const root = asRecord(payload);
  const keyObj = asRecord(root?.api_key);
  if (!keyObj) return null;
  if (typeof keyObj.id !== 'string' || typeof keyObj.status !== 'string') {
    return null;
  }
  return {
    id: keyObj.id,
    name: typeof keyObj.name === 'string' ? keyObj.name : '',
    prefix: typeof keyObj.prefix === 'string' ? keyObj.prefix : '',
    status: keyObj.status,
    creditLimit: toFiniteNumber(keyObj.credit_limit),
    creditUsed: toFiniteNumber(keyObj.credit_used) ?? 0,
    creditReserved: toFiniteNumber(keyObj.credit_reserved) ?? 0,
    creditRemaining: toFiniteNumber(keyObj.credit_remaining),
  };
}

function parseBalanceSummary(payload: unknown): BreezeCloudBalanceSummary | null {
  const root = asRecord(payload);
  if (!root) return null;
  const balance = toFiniteNumber(root.balance);
  if (balance === null) return null;
  const rawTopups = Array.isArray(root.topups) ? root.topups : [];
  const topups: BreezeCloudTopupItem[] = rawTopups
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .map((item) => ({
      topupId:
        typeof item.topup_id === 'string'
          ? item.topup_id
          : typeof item.id === 'string'
            ? item.id
            : null,
      amount: toFiniteNumber(item.amount),
      status:
        typeof item.status === 'string'
          ? item.status
          : typeof item.description === 'string'
            ? item.description
            : null,
      createdAt: typeof item.created_at === 'string' ? item.created_at : null,
    }));
  return {
    balance,
    balanceMillicredits: toFiniteNumber(root.balance_millicredits),
    settlementPending: Boolean(root.settlement_pending),
    settlementIntervalSeconds:
      toFiniteNumber(root.settlement_interval_seconds) ?? 60,
    topups,
  };
}

function parseEntitlements(payload: unknown): BreezeCloudEntitlements | null {
  const root = asRecord(payload);
  if (!root || typeof root.plan_code !== 'string') return null;
  return {
    planCode: root.plan_code,
    status: typeof root.status === 'string' ? root.status : 'unknown',
    billingInterval:
      typeof root.billing_interval === 'string' ? root.billing_interval : null,
    cancelAtPeriodEnd: Boolean(root.cancel_at_period_end),
    currentPeriodStart:
      typeof root.current_period_start === 'string'
        ? root.current_period_start
        : null,
    currentPeriodEnd:
      typeof root.current_period_end === 'string' ? root.current_period_end : null,
    monthlyCreativeCredits: toFiniteNumber(root.monthly_creative_credits) ?? 0,
    savedVoiceLimit: toFiniteNumber(root.saved_voice_limit) ?? 0,
    savedProjectLimit: toFiniteNumber(root.saved_project_limit) ?? 0,
    maxConcurrentGenerations: toFiniteNumber(root.max_concurrent_generations) ?? 1,
    studioLongFormAccess: Boolean(root.studio_long_form_access),
    commercialUseAllowed: Boolean(root.commercial_use_allowed),
  };
}

function parseVoiceRecord(raw: unknown): BreezeCloudVoice | null {
  const v = asRecord(raw);
  if (!v || typeof v.voice_id !== 'string' || typeof v.name !== 'string') {
    return null;
  }
  return {
    voiceId: v.voice_id,
    name: v.name,
    origin: typeof v.origin === 'string' ? v.origin : 'unknown',
    voiceType: typeof v.voice_type === 'string' ? v.voice_type : 'default',
    tags: Array.isArray(v.tags)
      ? v.tags.filter((t): t is string => typeof t === 'string')
      : [],
    isFavorited: Boolean(v.is_favorited),
    previewUrl: typeof v.preview_url === 'string' ? v.preview_url : null,
    description: typeof v.description === 'string' ? v.description : null,
    languageCode: typeof v.language_code === 'string' ? v.language_code : 'zh',
    gender: typeof v.gender === 'string' ? v.gender : null,
    age: typeof v.age === 'string' ? v.age : null,
    tone: Array.isArray(v.tone)
      ? v.tone.filter((t): t is string => typeof t === 'string')
      : [],
    accent: typeof v.accent === 'string' ? v.accent : null,
    createdAtUnix: toFiniteNumber(v.created_at_unix),
  };
}

export async function getBreezeCloudStatus(override?: {
  apiKey?: string;
  baseUrl?: string;
}): Promise<BreezeCloudStatusResponse> {
  const checkedAt = new Date().toISOString();
  const savedView = getBreezeCloudConfig();
  const eff = getEffectiveBreezeCloudConfig();

  const apiKey =
    override?.apiKey !== undefined
      ? validateBreezeCloudApiKey(override.apiKey)
      : eff.apiKey;
  const baseUrl =
    override?.baseUrl !== undefined && override.baseUrl.trim() !== ''
      ? validateBreezeCloudBaseUrl(override.baseUrl)
      : eff.baseUrl;

  if (!apiKey) {
    return {
      status: 'unconfigured',
      loggedIn: false,
      readyToGenerate: false,
      message: '尚未配置 Breeze 云端 API Key，请前往 breezeblue.ai 获取 brz_ 密钥。',
      checkedAt,
      config: savedView,
    };
  }

  // Query sequentially to reuse one TLS keep-alive connection (avoids ECONNRESET on direct/proxied networks)
  // and short-circuit immediately on 401/403 before firing extra requests.
  const keyRes = await fetchBreezeJson(`${baseUrl}/v1/api-keys/current`, apiKey);
  if (keyRes.status === 401) {
    return {
      status: 'invalid_or_expired',
      loggedIn: false,
      readyToGenerate: false,
      message:
        keyRes.error?.message ||
        'Breeze 云端 API Key 无效、已禁用或已删除（HTTP 401）。',
      errorCode: keyRes.error?.code || 'AUTH_REQUIRED',
      requestId: keyRes.requestId,
      checkedAt,
      config: savedView,
    };
  }
  if (keyRes.status === 403) {
    return {
      status: 'forbidden',
      loggedIn: false,
      readyToGenerate: false,
      message:
        keyRes.error?.message ||
        'Breeze 云端 API Key 权限受限（HTTP 403 Forbidden）。',
      errorCode: keyRes.error?.code || 'FORBIDDEN',
      requestId: keyRes.requestId,
      checkedAt,
      config: savedView,
    };
  }
  if (!keyRes.ok) {
    const errCode =
      keyRes.error?.code ||
      (keyRes.status === 429
        ? 'RATE_LIMITED'
        : keyRes.networkError
          ? 'network_error'
          : `http_${keyRes.status || 'error'}`);
    const retryNote =
      keyRes.error?.retryAfterSec !== undefined
        ? `（请在 ${keyRes.error.retryAfterSec}s 后重试）`
        : '';
    return {
      status: 'query_failed',
      loggedIn: false,
      readyToGenerate: false,
      message: `${keyRes.error?.message || keyRes.networkError || '查询 Breeze 云端账号状态失败'}${retryNote}`,
      errorCode: errCode,
      requestId: keyRes.requestId,
      checkedAt,
      config: savedView,
    };
  }

  const balRes = await fetchBreezeJson(`${baseUrl}/v1/balance`, apiKey);
  const entRes = await fetchBreezeJson(`${baseUrl}/v1/entitlements`, apiKey);

  const requestId = keyRes.requestId || balRes.requestId || entRes.requestId;

  const first401 = [keyRes, balRes, entRes].find((r) => r.status === 401);
  if (first401) {
    return {
      status: 'invalid_or_expired',
      loggedIn: false,
      readyToGenerate: false,
      message:
        first401.error?.message ||
        'Breeze 云端 API Key 无效、已禁用或已删除（HTTP 401）。',
      errorCode: first401.error?.code || 'AUTH_REQUIRED',
      requestId: first401.requestId || requestId,
      checkedAt,
      config: savedView,
    };
  }

  const first403 = [keyRes, balRes, entRes].find((r) => r.status === 403);
  if (first403) {
    return {
      status: 'forbidden',
      loggedIn: false,
      readyToGenerate: false,
      message:
        first403.error?.message ||
        'Breeze 云端 API Key 权限受限（HTTP 403 Forbidden）。',
      errorCode: first403.error?.code || 'FORBIDDEN',
      requestId: first403.requestId || requestId,
      checkedAt,
      config: savedView,
    };
  }

  if (!keyRes.ok || !balRes.ok || !entRes.ok) {
    const failed = !keyRes.ok ? keyRes : !balRes.ok ? balRes : entRes;
    const errCode =
      failed.error?.code ||
      (failed.status === 429
        ? 'RATE_LIMITED'
        : failed.networkError
          ? 'network_error'
          : `http_${failed.status || 'error'}`);
    const retryNote =
      failed.error?.retryAfterSec !== undefined
        ? `（请在 ${failed.error.retryAfterSec}s 后重试）`
        : '';
    return {
      status: 'query_failed',
      loggedIn: false,
      readyToGenerate: false,
      message: `${failed.error?.message || failed.networkError || '查询 Breeze 云端账号状态失败'}${retryNote}`,
      errorCode: errCode,
      requestId: failed.requestId || requestId,
      checkedAt,
      config: savedView,
    };
  }

  const apiKeyInfo = parseCurrentApiKey(keyRes.data);
  const balance = parseBalanceSummary(balRes.data);
  const entitlements = parseEntitlements(entRes.data);

  if (!apiKeyInfo || !balance || !entitlements) {
    return {
      status: 'query_failed',
      loggedIn: false,
      readyToGenerate: false,
      message: 'Breeze 云端返回了无法识别的账号/余额/权益响应结构。',
      errorCode: 'invalid_response',
      requestId,
      checkedAt,
      config: savedView,
    };
  }

  if (apiKeyInfo.status.toLowerCase() === 'disabled') {
    return {
      status: 'invalid_or_expired',
      loggedIn: false,
      readyToGenerate: false,
      message: `API Key「${apiKeyInfo.name || apiKeyInfo.prefix}」当前已被禁用。`,
      errorCode: 'AUTH_REQUIRED',
      requestId,
      checkedAt,
      config: savedView,
      apiKeyInfo,
      balance,
      entitlements,
    };
  }

  if (
    apiKeyInfo.creditLimit !== null &&
    apiKeyInfo.creditRemaining !== null &&
    apiKeyInfo.creditRemaining <= 0
  ) {
    return {
      status: 'key_budget_exceeded',
      loggedIn: true,
      readyToGenerate: false,
      message: `当前 API Key 独立预算已耗尽（上限 ${apiKeyInfo.creditLimit} 积分），请在 Breeze 控制台调高或重置 Key 预算。`,
      errorCode: 'API_KEY_CREDIT_LIMIT_EXCEEDED',
      requestId,
      checkedAt,
      config: savedView,
      apiKeyInfo,
      balance,
      entitlements,
    };
  }

  if (balance.balance <= 0) {
    return {
      status: 'insufficient_balance',
      loggedIn: true,
      readyToGenerate: false,
      message: 'Breeze 云端账号已登录，但积分余额为 0，请前往控制台充值后再试。',
      errorCode: 'BILLING_INSUFFICIENT_CREDITS',
      requestId,
      checkedAt,
      config: savedView,
      apiKeyInfo,
      balance,
      entitlements,
    };
  }

  return {
    status: 'authenticated',
    loggedIn: true,
    readyToGenerate: true,
    message: `Breeze 云端已就绪（套餐 ${entitlements.planCode} · 剩余 ${balance.balance} 积分）。`,
    requestId,
    checkedAt,
    config: savedView,
    apiKeyInfo,
    balance,
    entitlements,
  };
}

export async function verifyBreezeCloudCredentials(override?: {
  apiKey?: string;
  baseUrl?: string;
}): Promise<BreezeCloudStatusResponse> {
  return getBreezeCloudStatus(override);
}

const PAUSE_TAG_STRIP_REGEX =
  /\[(?:停顿|pause)\s*[:：]?\s*\d+(?:\.\d+)?\s*(?:ms|s|秒)?\s*\]|\(pause\s*[:：]?\s*\d+(?:\.\d+)?\s*(?:ms|s|秒)?\s*\)/gi;

function isCjkBillableChar(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana & Katakana
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
    (cp >= 0x20000 && cp <= 0x2a6df) // CJK Extension B
  );
}

export function estimateBreezeTextMetering(rawText: string): {
  textCharacters: number;
  cjkCharacters: number;
  otherCharacters: number;
  billableUnits: number;
  estimatedCredits: number;
  segmentCount: number;
} {
  const effective = rawText
    .replace(PAUSE_TAG_STRIP_REGEX, '')
    .replace(/\r\n/g, '\n')
    .trim();

  let textCharacters = 0;
  let cjkCharacters = 0;
  let otherCharacters = 0;

  for (const ch of effective) {
    textCharacters += 1;
    const cp = ch.codePointAt(0) ?? 0;
    if (isCjkBillableChar(cp)) {
      cjkCharacters += 1;
    } else {
      otherCharacters += 1;
    }
  }

  const billableUnits = cjkCharacters * 2 + otherCharacters;
  const estimatedCredits = Math.round((billableUnits / 10) * 1000) / 1000;
  const segments = splitTextForBreezeCloud(effective, 950);

  return {
    textCharacters,
    cjkCharacters,
    otherCharacters,
    billableUnits,
    estimatedCredits,
    segmentCount: Math.max(1, segments.length),
  };
}

export function splitTextForBreezeCloud(text: string, maxChars = 950): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if ([...trimmed].length <= maxChars) return [trimmed];

  const sentences = trimmed
    .split(/(?<=[。！？；.!?\n])/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = '';

  const flush = () => {
    if (current.trim()) {
      chunks.push(current.trim());
      current = '';
    }
  };

  for (const sent of sentences) {
    const sentChars = [...sent];
    if (sentChars.length > maxChars) {
      flush();
      for (let i = 0; i < sentChars.length; i += maxChars) {
        chunks.push(sentChars.slice(i, i + maxChars).join(''));
      }
      continue;
    }
    const needsSpace =
      Boolean(current) &&
      /[A-Za-z0-9]$/.test(current) &&
      /^[A-Za-z0-9]/.test(sent);
    if ([...current].length + sentChars.length + (needsSpace ? 1 : 0) > maxChars) {
      flush();
    }
    current = current ? (needsSpace ? `${current} ${sent}` : `${current}${sent}`) : sent;
  }
  flush();
  return chunks;
}

export function normalizeAudioTagsForBreezeCloud(text: string): string {
  return text
    .replace(/\[清嗓子\]/g, '[清嗓]')
    .replace(/\(laugh\)/gi, '(laughs)')
    .replace(/\(sigh\)/gi, '(sighs)')
    .replace(/\(cough\)/gi, '(coughs)')
    .replace(/\(chuckle\)/gi, '(chuckles)')
    .replace(/\(gasp\)/gi, '(gasps)');
}

export async function getBreezeCloudPreflight(params?: {
  text?: string;
  modelId?: BreezeCloudModelId;
}): Promise<BreezeCloudPreflightResponse> {
  const eff = getEffectiveBreezeCloudConfig();
  const modelId = normalizeModelId(params?.modelId ?? eff.defaultModel);
  const metering = estimateBreezeTextMetering(params?.text || '');
  const statusSummary = await getBreezeCloudStatus();

  const blockers: string[] = [];
  const warnings: string[] = [];

  const statusBlockers: Partial<Record<BreezeCloudAuthStatus, string>> = {
    unconfigured: '尚未配置 Breeze 云端 API Key，请先在「Breeze 云端」抽屉中保存并校验密钥。',
    invalid_or_expired: 'Breeze 云端 API Key 无效或已被禁用，请更新密钥后重试。',
    forbidden: 'Breeze 云端 API Key 权限不足（403 Forbidden）。',
    query_failed: `无法校验 Breeze 云端账号状态：${statusSummary.message}`,
    insufficient_balance: '当前 Breeze 云端账户积分余额为 0，请前往控制台充值。',
    key_budget_exceeded: '当前 API Key 独立预算已用尽，请在控制台调高或重置 Key 预算。',
  };

  const authBlocker = statusBlockers[statusSummary.status];
  if (authBlocker) {
    blockers.push(authBlocker);
  }

  if (statusSummary.status === 'authenticated' && statusSummary.balance) {
    if (
      metering.estimatedCredits > 0 &&
      statusSummary.balance.balance < metering.estimatedCredits
    ) {
      blockers.push(
        `当前剩余积分（${statusSummary.balance.balance}）低于本次预估消耗（${metering.estimatedCredits} 积分）。`,
      );
    }
    if (
      statusSummary.apiKeyInfo?.creditRemaining !== null &&
      statusSummary.apiKeyInfo?.creditRemaining !== undefined &&
      metering.estimatedCredits > 0 &&
      statusSummary.apiKeyInfo.creditRemaining < metering.estimatedCredits
    ) {
      blockers.push(
        `当前 API Key 剩余预算（${statusSummary.apiKeyInfo.creditRemaining} 积分）低于本次预估消耗（${metering.estimatedCredits} 积分）。`,
      );
    }
    if (statusSummary.balance.settlementPending) {
      warnings.push(
        `当前账户存在待落账消耗（每 ${statusSummary.balance.settlementIntervalSeconds}s 批量结算），显示余额可能略高于最终结算值。`,
      );
    }
    if (statusSummary.entitlements && !statusSummary.entitlements.commercialUseAllowed) {
      warnings.push('当前免费/非商用套餐生成音频仅限非商业用途。');
    }
  }

  if (metering.segmentCount > 1) {
    warnings.push(
      `文案超过单次 1000 字符上限，后端将自动切分为 ${metering.segmentCount} 段顺序合成后无缝拼接。`,
    );
  }

  return {
    ready: blockers.length === 0 && statusSummary.readyToGenerate,
    status: statusSummary.status,
    warnings,
    blockers,
    ...metering,
    modelId,
    statusSummary,
    usageSpec: BREEZE_CLOUD_USAGE_SPEC,
  };
}

function requireEffectiveCredentials(): { apiKey: string; baseUrl: string; defaultModel: BreezeCloudModelId; defaultVoiceId: string } {
  const eff = getEffectiveBreezeCloudConfig();
  if (!eff.apiKey) {
    throw new BreezeCloudApiError(
      '尚未配置 Breeze 云端 API Key，请先点击顶栏「Breeze 云端」完成配置。',
      { statusCode: 400, code: 'unconfigured' },
    );
  }
  return eff;
}

export async function listBreezeCloudModels(): Promise<
  Array<{
    modelId: string;
    name: string;
    description: string;
    languages: Array<{ languageId: string; name: string }>;
  }>
> {
  const { apiKey, baseUrl } = requireEffectiveCredentials();
  const res = await fetchBreezeJson(`${baseUrl}/v1/models`, apiKey);
  if (!res.ok) {
    throw new BreezeCloudApiError(
      res.error?.message || res.networkError || '获取 Breeze 云端模型列表失败',
      {
        statusCode: res.status || 502,
        code: res.error?.code || 'upstream_error',
        requestId: res.requestId,
        retryAfterSec: res.error?.retryAfterSec,
      },
    );
  }
  const arr = Array.isArray(res.data) ? res.data : [];
  return arr
    .map((m) => asRecord(m))
    .filter((m): m is Record<string, unknown> => Boolean(m))
    .map((m) => ({
      modelId: String(m.model_id || ''),
      name: String(m.name || m.model_id || ''),
      description: String(m.description || ''),
      languages: Array.isArray(m.languages)
        ? m.languages
            .map((l) => asRecord(l))
            .filter((l): l is Record<string, unknown> => Boolean(l))
            .map((l) => ({
              languageId: String(l.language_id || ''),
              name: String(l.name || ''),
            }))
        : [],
    }))
    .filter((m) => m.modelId);
}

export async function listBreezeCloudVoices(params?: {
  search?: string;
  languageCode?: string;
  primaryCategoryCode?: string;
  gender?: string;
  accent?: string;
  voiceType?: 'all' | 'default' | 'personal';
  sort?: string;
  sortDirection?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
  favoritesOnly?: boolean;
  refresh?: boolean;
}): Promise<BreezeCloudVoiceListResponse> {
  const { apiKey, baseUrl } = requireEffectiveCredentials();
  const sp = new URLSearchParams();
  if (params?.search?.trim()) sp.set('search', params.search.trim());
  if (params?.languageCode?.trim()) sp.set('language_code', params.languageCode.trim());
  if (params?.primaryCategoryCode?.trim()) {
    sp.set('primary_category_code', params.primaryCategoryCode.trim());
  }
  if (params?.gender?.trim()) sp.set('gender', params.gender.trim());
  if (params?.accent?.trim()) sp.set('accent', params.accent.trim());
  if (params?.voiceType) sp.set('voice_type', params.voiceType);
  if (params?.sort?.trim()) sp.set('sort', params.sort.trim());
  if (params?.sortDirection) sp.set('sort_direction', params.sortDirection);
  if (params?.page && params.page >= 1) sp.set('page', String(params.page));
  sp.set('page_size', String(Math.min(100, Math.max(1, params?.pageSize ?? 50))));
  if (params?.favoritesOnly) sp.set('favorites_only', 'true');

  const qs = sp.toString();
  const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
  const cacheKey = `${baseUrl}|${keyHash}|${qs}`;

  if (!params?.refresh) {
    const cached = voiceListCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const res = await fetchBreezeJson(
    `${baseUrl}/v1/voices${qs ? `?${qs}` : ''}`,
    apiKey,
  );
  if (!res.ok) {
    throw new BreezeCloudApiError(
      res.error?.message || res.networkError || '获取 Breeze 云端音色库失败',
      {
        statusCode: res.status || 502,
        code: res.error?.code || 'upstream_error',
        requestId: res.requestId,
        retryAfterSec: res.error?.retryAfterSec,
      },
    );
  }

  const root = asRecord(res.data);
  const rawVoices = Array.isArray(root?.voices) ? root.voices : [];
  const voices = rawVoices
    .map((item) => parseVoiceRecord(item))
    .filter((v): v is BreezeCloudVoice => Boolean(v));

  const out: BreezeCloudVoiceListResponse = {
    voices,
    hasMore: Boolean(root?.has_more),
    nextPageToken:
      typeof root?.next_page_token === 'string' ? root.next_page_token : null,
    total: toFiniteNumber(root?.total) ?? voices.length,
    page: toFiniteNumber(root?.page) ?? (params?.page ?? 1),
    pageSize: toFiniteNumber(root?.page_size) ?? (params?.pageSize ?? 50),
  };

  voiceListCache.set(cacheKey, {
    expiresAt: Date.now() + VOICE_CACHE_TTL_MS,
    data: out,
  });
  return out;
}

export async function createBreezeCloudDesignPreview(params: {
  voiceDescription: string;
  text?: string;
  modelId?: BreezeCloudModelId;
  languageCode?: string;
  guidanceScale?: number;
  previewCount?: number;
}): Promise<BreezeCloudDesignPreviewResponse> {
  const { apiKey, baseUrl, defaultModel } = requireEffectiveCredentials();
  const body: Record<string, unknown> = {
    voice_description: params.voiceDescription.trim().slice(0, 500),
    model_id: normalizeModelId(params.modelId ?? defaultModel),
  };
  if (params.text?.trim()) {
    body.text = params.text.trim().slice(0, 500);
  }
  if (params.languageCode?.trim()) {
    body.language_code = params.languageCode.trim().toLowerCase();
  }
  if (typeof params.guidanceScale === 'number' && Number.isFinite(params.guidanceScale)) {
    body.guidance_scale = Math.max(1.0, Math.min(10.0, params.guidanceScale));
  }
  if (typeof params.previewCount === 'number' && Number.isFinite(params.previewCount)) {
    body.preview_count = Math.max(1, Math.min(3, Math.round(params.previewCount)));
  }

  const res = await fetchBreezeJson(
    `${baseUrl}/v1/voice-previews/design?output_format=mp3`,
    apiKey,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    config.breezeCloudTimeoutMs,
  );
  if (!res.ok) {
    throw new BreezeCloudApiError(
      res.error?.message || res.networkError || '云端音色设计预览生成失败',
      {
        statusCode: res.status || 502,
        code: res.error?.code || 'VOICE_DESIGN_FAILED',
        requestId: res.requestId,
        retryAfterSec: res.error?.retryAfterSec,
      },
    );
  }

  const root = asRecord(res.data);
  const rawPreviews = Array.isArray(root?.previews) ? root.previews : [];
  const previews = rawPreviews
    .map((p) => asRecord(p))
    .filter((p): p is Record<string, unknown> => Boolean(p))
    .map((p) => {
      const mediaType =
        typeof p.media_type === 'string' && p.media_type.trim()
          ? p.media_type.trim()
          : 'audio/mpeg';
      const b64 = typeof p.audio_base_64 === 'string' ? p.audio_base_64 : '';
      return {
        generatedVoiceId: String(p.generated_voice_id || ''),
        audioDataUrl: b64 ? `data:${mediaType};base64,${b64}` : '',
        mediaType,
        durationSecs: toFiniteNumber(p.duration_secs),
      };
    })
    .filter((p) => p.generatedVoiceId);

  const rawUsage = asRecord(root?.usage);
  return {
    previews,
    text: typeof root?.text === 'string' ? root.text : params.text || '',
    usage: rawUsage
      ? {
          textCharacters: toFiniteNumber(rawUsage.text_characters) ?? 0,
          cjkCharacters: toFiniteNumber(rawUsage.cjk_characters) ?? 0,
          otherCharacters: toFiniteNumber(rawUsage.other_characters) ?? 0,
          billableUnits: toFiniteNumber(rawUsage.billable_units) ?? 0,
        }
      : null,
  };
}

export async function createBreezeCloudClonePreview(params: {
  filePath: string;
  filename?: string;
  mimeType?: string;
  name?: string;
  description?: string;
  referenceLanguageCode?: 'zh';
  removeBackgroundNoise?: boolean;
  fetchPreviewAudio?: boolean;
}): Promise<BreezeCloudClonePreviewResponse> {
  const { apiKey, baseUrl } = requireEffectiveCredentials();
  if (!fs.existsSync(params.filePath)) {
    throw new BreezeCloudApiError(`参考音频文件不存在：${params.filePath}`, {
      statusCode: 404,
      code: 'file_not_found',
    });
  }

  const stat = fs.statSync(params.filePath);
  if (stat.size > 5 * 1024 * 1024) {
    throw new BreezeCloudApiError(
      `参考音频超过 Breeze 云端 5 MB 上限（当前 ${(stat.size / 1024 / 1024).toFixed(2)} MB）`,
      { statusCode: 400, code: 'file_too_large' },
    );
  }

  const fileBuf = fs.readFileSync(params.filePath);
  const filename = params.filename || path.basename(params.filePath) || 'reference.wav';
  const mimeType = params.mimeType || 'audio/wav';

  const form = new FormData();
  form.append('files', new Blob([fileBuf], { type: mimeType }), filename);
  if (params.name?.trim()) {
    form.append('name', params.name.trim().slice(0, 80));
  }
  if (params.description?.trim()) {
    form.append('description', params.description.trim());
  }
  if (params.referenceLanguageCode === 'zh') {
    form.append('reference_language_code', 'zh');
  }
  if (params.removeBackgroundNoise) {
    form.append('remove_background_noise', 'true');
  }

  const res = await fetchBreezeJson(
    `${baseUrl}/v1/voice-previews/clone`,
    apiKey,
    {
      method: 'POST',
      body: form,
    },
    config.breezeCloudTimeoutMs,
  );
  if (!res.ok) {
    throw new BreezeCloudApiError(
      res.error?.message || res.networkError || '云端声音克隆预览生成失败',
      {
        statusCode: res.status || 502,
        code: res.error?.code || 'VOICE_CLONE_FAILED',
        requestId: res.requestId,
        retryAfterSec: res.error?.retryAfterSec,
      },
    );
  }

  const root = asRecord(res.data);
  const generatedVoiceId =
    typeof root?.generated_voice_id === 'string' ? root.generated_voice_id : '';
  if (!generatedVoiceId) {
    throw new BreezeCloudApiError('Breeze 云端克隆预览未返回 generated_voice_id', {
      statusCode: 502,
      code: 'invalid_response',
      requestId: res.requestId,
    });
  }

  let previewAudioUrl: string | null = null;
  if (params.fetchPreviewAudio) {
    try {
      const previewResp = await fetch(
        `${baseUrl}/v1/voice-previews/${encodeURIComponent(generatedVoiceId)}/stream`,
        {
          headers: { 'xi-api-key': apiKey },
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (previewResp.ok) {
        const ct = previewResp.headers.get('content-type') || 'audio/mpeg';
        const buf = Buffer.from(await previewResp.arrayBuffer());
        if (buf.length > 0) {
          previewAudioUrl = `data:${ct};base64,${buf.toString('base64')}`;
        }
      }
    } catch {
      // non-fatal if preview stream download fails
    }
  }

  const rawUsage = asRecord(root?.usage);
  return {
    generatedVoiceId,
    requiresVerification: Boolean(root?.requires_verification),
    previewAudioUrl,
    usage: rawUsage
      ? {
          textCharacters: toFiniteNumber(rawUsage.text_characters) ?? 0,
          cjkCharacters: toFiniteNumber(rawUsage.cjk_characters) ?? 0,
          otherCharacters: toFiniteNumber(rawUsage.other_characters) ?? 0,
          billableUnits: toFiniteNumber(rawUsage.billable_units) ?? 0,
        }
      : null,
  };
}

export async function saveBreezeCloudVoicePreview(params: {
  generatedVoiceId: string;
  voiceName?: string;
  voiceDescription?: string;
  languageCode?: string;
  gender?: 'male' | 'female' | 'neutral' | null;
  age?: 'child' | 'young' | 'middle_aged' | 'old' | null;
  tone?: string[];
  accent?: string | null;
  tags?: string[];
}): Promise<BreezeCloudVoice> {
  const { apiKey, baseUrl } = requireEffectiveCredentials();
  const body: Record<string, unknown> = {
    language_code: (params.languageCode || 'zh').toLowerCase(),
  };
  if (params.voiceName?.trim()) {
    body.voice_name = params.voiceName.trim().slice(0, 80);
  }
  if (params.voiceDescription?.trim()) {
    body.voice_description = params.voiceDescription.trim().slice(0, 1000);
  }
  if (params.gender) body.gender = params.gender;
  if (params.age) body.age = params.age;
  if (params.tone && params.tone.length > 0) body.tone = params.tone.slice(0, 3);
  if (params.accent) body.accent = params.accent;
  if (params.tags && params.tags.length > 0) body.tags = params.tags.slice(0, 20);

  const res = await fetchBreezeJson(
    `${baseUrl}/v1/voice-previews/${encodeURIComponent(params.generatedVoiceId)}/save`,
    apiKey,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    30_000,
  );
  if (!res.ok) {
    throw new BreezeCloudApiError(
      res.error?.message || res.networkError || '保存云端音色失败',
      {
        statusCode: res.status || 502,
        code: res.error?.code || 'save_voice_failed',
        requestId: res.requestId,
        retryAfterSec: res.error?.retryAfterSec,
      },
    );
  }

  invalidateBreezeCloudVoiceCache();
  const voice = parseVoiceRecord(res.data);
  if (!voice) {
    throw new BreezeCloudApiError('保存云端音色返回了无法识别的结构', {
      statusCode: 502,
      code: 'invalid_response',
      requestId: res.requestId,
    });
  }
  return voice;
}

export async function deleteBreezeCloudVoice(voiceId: string): Promise<{ deleted: boolean }> {
  const { apiKey, baseUrl } = requireEffectiveCredentials();
  const res = await fetchBreezeJson(
    `${baseUrl}/v1/voices/${encodeURIComponent(voiceId)}`,
    apiKey,
    { method: 'DELETE' },
    20_000,
  );
  if (!res.ok && res.status !== 404) {
    throw new BreezeCloudApiError(
      res.error?.message || res.networkError || '删除云端音色失败',
      {
        statusCode: res.status || 502,
        code: res.error?.code || 'delete_voice_failed',
        requestId: res.requestId,
      },
    );
  }
  invalidateBreezeCloudVoiceCache();
  return { deleted: true };
}

export async function renameBreezeCloudVoice(
  voiceId: string,
  name: string,
): Promise<boolean> {
  try {
    const { apiKey, baseUrl } = requireEffectiveCredentials();
    const form = new FormData();
    form.append('name', name.trim().slice(0, 80));
    const res = await fetchBreezeJson(
      `${baseUrl}/v1/voices/${encodeURIComponent(voiceId)}`,
      apiKey,
      { method: 'PATCH', body: form },
      15_000,
    );
    if (res.ok) invalidateBreezeCloudVoiceCache();
    return res.ok;
  } catch {
    return false;
  }
}

export interface BreezeCloudWordTimestamp {
  index: number;
  word: string;
  start: number;
  end: number;
}

export async function synthesizeBreezeCloudSpeech(params: {
  voiceId: string;
  text: string;
  modelId?: BreezeCloudModelId;
  languageCode?: string;
  instructions?: string;
  guidanceScale?: number;
  speed?: number;
  volume?: number;
  useSpeakerBoost?: boolean;
  withTimestamps?: boolean;
}): Promise<{
  audioBuffer: Buffer;
  contentType: string;
  wordTimestamps?: BreezeCloudWordTimestamp[];
  requestId?: string;
}> {
  const { apiKey, baseUrl, defaultModel } = requireEffectiveCredentials();
  const voiceId = params.voiceId.trim();
  if (!voiceId) {
    throw new BreezeCloudApiError(
      'Breeze 云端合成必须指定一个云端音色 (voiceId)，请先在云端音色库中选择或保存音色。',
      { statusCode: 400, code: 'missing_voice_id' },
    );
  }

  const normalizedText = normalizeAudioTagsForBreezeCloud(params.text).trim();
  if (!normalizedText) {
    throw new BreezeCloudApiError('口播文案不能为空', {
      statusCode: 400,
      code: 'empty_text',
    });
  }

  const voiceSettings: Record<string, unknown> = {};
  if (typeof params.guidanceScale === 'number' && Number.isFinite(params.guidanceScale)) {
    voiceSettings.guidance_scale = Math.max(1.0, Math.min(10.0, params.guidanceScale));
  }
  if (typeof params.speed === 'number' && Number.isFinite(params.speed)) {
    voiceSettings.speed = Math.max(0.5, Math.min(2.0, params.speed));
  }
  if (typeof params.volume === 'number' && Number.isFinite(params.volume)) {
    voiceSettings.volume = Math.max(0.01, Math.min(2.0, params.volume));
  }
  if (typeof params.useSpeakerBoost === 'boolean') {
    voiceSettings.use_speaker_boost = params.useSpeakerBoost;
  }

  const payload: Record<string, unknown> = {
    text: normalizedText,
    model_id: normalizeModelId(params.modelId ?? defaultModel),
  };
  if (params.languageCode?.trim()) {
    payload.language_code = params.languageCode.trim().toLowerCase();
  }
  if (params.instructions?.trim()) {
    payload.instructions = params.instructions.trim();
  }
  if (Object.keys(voiceSettings).length > 0) {
    payload.voice_settings = voiceSettings;
  }

  const useTimestamps = params.withTimestamps !== false;
  const endpoint = useTimestamps
    ? `${baseUrl}/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=wav_24000`
    : `${baseUrl}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=wav_24000`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: useTimestamps ? 'application/json' : 'audio/wav, audio/mpeg, */*',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.breezeCloudTimeoutMs),
  });

  const requestId =
    resp.headers.get('x-request-id') ||
    resp.headers.get('x-breeze-request-id') ||
    undefined;

  if (!resp.ok) {
    const err = await parseBreezeErrorResponse(resp);
    throw new BreezeCloudApiError(err.message, {
      statusCode: resp.status,
      code: err.code,
      requestId: err.requestId || requestId,
      retryAfterSec: err.retryAfterSec,
    });
  }

  if (useTimestamps) {
    const json = asRecord(await resp.json());
    const b64 = typeof json?.audio_base64 === 'string' ? json.audio_base64 : '';
    if (!b64) {
      throw new BreezeCloudApiError('Breeze 云端时间戳接口未返回 audio_base64', {
        statusCode: 502,
        code: 'invalid_response',
        requestId,
      });
    }
    const audioBuffer = Buffer.from(b64, 'base64');
    const contentType =
      typeof json?.content_type === 'string' ? json.content_type : 'audio/wav';
    const rawTs = Array.isArray(json?.word_timestamps) ? json.word_timestamps : [];
    const wordTimestamps: BreezeCloudWordTimestamp[] = rawTs
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item))
      .map((item) => ({
        index: toFiniteNumber(item.index) ?? 0,
        word: typeof item.word === 'string' ? item.word : '',
        start: toFiniteNumber(item.start) ?? 0,
        end: toFiniteNumber(item.end) ?? 0,
      }))
      .filter((item) => item.word.length > 0);
    return {
      audioBuffer,
      contentType,
      wordTimestamps,
      requestId,
    };
  }

  const audioBuffer = Buffer.from(await resp.arrayBuffer());
  return {
    audioBuffer,
    contentType: resp.headers.get('content-type') || 'audio/wav',
    requestId,
  };
}

/**
 * Helper used by both Kaikou sync and direct cloud clone:
 * uploads a local audio file to /v1/voice-previews/clone and saves it as a reusable cloud voice_id.
 */
export async function cloneAndSaveLocalAudioToBreezeCloud(params: {
  filePath: string;
  voiceName: string;
  description?: string;
  languageCode?: string;
  removeBackgroundNoise?: boolean;
}): Promise<{ voice: BreezeCloudVoice; generatedVoiceId: string }> {
  const lang = (params.languageCode || 'zh').toLowerCase();
  const preview = await createBreezeCloudClonePreview({
    filePath: params.filePath,
    name: params.voiceName,
    description: params.description,
    referenceLanguageCode: lang === 'zh' ? 'zh' : undefined,
    removeBackgroundNoise: params.removeBackgroundNoise,
    fetchPreviewAudio: false,
  });
  const voice = await saveBreezeCloudVoicePreview({
    generatedVoiceId: preview.generatedVoiceId,
    voiceName: params.voiceName,
    voiceDescription: params.description,
    languageCode: lang,
  });
  return { voice, generatedVoiceId: preview.generatedVoiceId };
}
