import fs from 'node:fs';
import path from 'node:path';
import type {
  HeyGenAccountSummary,
  HeyGenAuthStatus,
  HeyGenAvatarModel,
  HeyGenBillingType,
  HeyGenConfigView,
  HeyGenKeyInfo,
  HeyGenPreflightResponse,
  HeyGenResolution,
  HeyGenStatusResponse,
  HeyGenUsageSpec,
} from '@dh/shared';
import { config } from '../config.js';
import { db } from '../db.js';
import {
  decryptSecret,
  encryptSecret,
  validateProviderBaseUrlStrict,
} from '../security.js';

const HEYGEN_ALLOWED_HOSTS = ['api.heygen.com'] as const;

const HEYGEN_PROVIDER_KEY = 'heygen';
const HEYGEN_DIRECT_JOB_PROVIDER = 'heygen-direct';

export class HeyGenApiError extends Error {
  statusCode: number;
  code: string;
  requestId?: string;
  retryAfterSec?: number;
  docUrl?: string;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    options?: {
      requestId?: string;
      retryAfterSec?: number;
      docUrl?: string;
    },
  ) {
    super(message);
    this.name = 'HeyGenApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.requestId = options?.requestId;
    this.retryAfterSec = options?.retryAfterSec;
    this.docUrl = options?.docUrl;
  }
}

export const HEYGEN_USAGE_SPEC: HeyGenUsageSpec = {
  apiVersion: 'v3',
  authHeader: 'X-Api-Key',
  docsUrl: 'https://developers.heygen.com/docs/models/avatar-6',
  apiKeySettingsUrl: 'https://app.heygen.com/developers/api',
  clipDurationRangeSec: { min: 2, max: 60 },
  billingRule:
    '这里显示的是按整秒向上取整的上限估算，不是账单实扣。实际扣费以 HeyGen 账户结算、折扣和短片编码偏差为准，工作台不会为了对账去调用付费生成接口。单段音频支持 2–60 秒；Avatar 6 Turbo 1080p 约 10 积分/秒（$0.05/秒）、2K 约 18 积分/秒（$0.09/秒）；Avatar 6 标准版 1080p 约 20 积分/秒（$0.10/秒）、2K 约 29 积分/秒（$0.145/秒）。',
  shortClipToleranceNote:
    'HeyGen 返回的短视频成片时长可能存在约 0.1 秒的编码偏差；工作台时间线校验允许最多 3 帧（约 0.1s@30fps）尾帧微差并自动定格补齐。',
  models: [
    {
      model: 'heygen-avatar-6-turbo',
      label: 'HeyGen Avatar 6 Turbo',
      creditsPerSec1080p: 10,
      usdPerSec1080p: 0.05,
      creditsPerSec2k: 18,
      usdPerSec2k: 0.09,
    },
    {
      model: 'heygen-avatar-6',
      label: 'HeyGen Avatar 6',
      creditsPerSec1080p: 20,
      usdPerSec1080p: 0.1,
      creditsPerSec2k: 29,
      usdPerSec2k: 0.145,
    },
  ],
};

interface ProviderConfigRow {
  provider: string;
  api_key: string;
  base_url: string;
  default_model: string;
  default_resolution: string;
  updated_at: string;
}

interface EffectiveHeyGenConfig {
  apiKey: string;
  source: 'database' | 'env' | 'none';
  baseUrl: string;
  defaultModel: HeyGenAvatarModel;
  defaultResolution: HeyGenResolution;
  updatedAt?: string;
}

function normalizeModel(model?: string | null): HeyGenAvatarModel {
  return model === 'heygen-avatar-6' ? 'heygen-avatar-6' : 'heygen-avatar-6-turbo';
}

function normalizeResolution(resolution?: string | null): HeyGenResolution {
  return resolution === '2k' ? '2k' : '1080p';
}

export function maskApiKey(apiKey: string): string {
  const key = apiKey.trim();
  if (!key) return '';
  if (key.length <= 4) return '****';
  if (key.length <= 8) return `${key.slice(0, 2)}••••${key.slice(-2)}`;
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function validateHeyGenApiKey(rawKey: string): string {
  const trimmedKey = rawKey.trim();
  if (!trimmedKey) {
    throw new HeyGenApiError(400, 'invalid_api_key', 'apiKey cannot be empty');
  }
  if (!/^[\x20-\x7e]+$/.test(trimmedKey)) {
    throw new HeyGenApiError(
      400,
      'invalid_api_key',
      'apiKey must contain only printable ASCII characters without control characters or newlines',
    );
  }
  return trimmedKey;
}

export function validateHeyGenBaseUrl(rawUrl: string): string {
  const res = validateProviderBaseUrlStrict(rawUrl, {
    allowedHosts: HEYGEN_ALLOWED_HOSTS,
    allowCustom: config.allowCustomProviderUrls,
    providerName: 'HeyGen',
  });
  if (!res.ok) {
    throw new HeyGenApiError(400, 'invalid_base_url', res.message);
  }
  return res.normalized;
}

export function getEffectiveHeyGenConfig(): EffectiveHeyGenConfig {
  const row = db
    .prepare('SELECT * FROM provider_configs WHERE provider = ?')
    .get(HEYGEN_PROVIDER_KEY) as ProviderConfigRow | undefined;

  const dbKey = decryptSecret(row?.api_key, config.secretMasterKey);
  const envKey = config.heygenApiKey ? config.heygenApiKey.trim() : '';
  const apiKey = dbKey || envKey;
  const source: 'database' | 'env' | 'none' = dbKey
    ? 'database'
    : envKey
      ? 'env'
      : 'none';

  const baseUrl = (
    (row?.base_url ? row.base_url.trim() : '') ||
    config.heygenApiBase ||
    'https://api.heygen.com'
  ).replace(/\/+$/, '');

  return {
    apiKey,
    source,
    baseUrl,
    defaultModel: normalizeModel(row?.default_model),
    defaultResolution: normalizeResolution(row?.default_resolution),
    updatedAt: row?.updated_at || undefined,
  };
}

export function hasEffectiveHeyGenKey(): boolean {
  return Boolean(getEffectiveHeyGenConfig().apiKey);
}

export function getHeyGenConfig(): HeyGenConfigView {
  const eff = getEffectiveHeyGenConfig();
  return {
    configured: Boolean(eff.apiKey),
    source: eff.source,
    maskedApiKey: maskApiKey(eff.apiKey),
    baseUrl: eff.baseUrl,
    defaultModel: eff.defaultModel,
    defaultResolution: eff.defaultResolution,
    ...(eff.updatedAt ? { updatedAt: eff.updatedAt } : {}),
  };
}

export function saveHeyGenConfig(input: {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: HeyGenAvatarModel;
  defaultResolution?: HeyGenResolution;
}): HeyGenConfigView {
  const existingRow = db
    .prepare('SELECT * FROM provider_configs WHERE provider = ?')
    .get(HEYGEN_PROVIDER_KEY) as ProviderConfigRow | undefined;
  const eff = getEffectiveHeyGenConfig();

  let nextDbApiKey = decryptSecret(existingRow?.api_key, config.secretMasterKey);
  if (input.apiKey !== undefined) {
    nextDbApiKey = validateHeyGenApiKey(input.apiKey);
  } else if (!eff.apiKey) {
    throw new HeyGenApiError(
      400,
      'missing_api_key',
      'API Key is required for initial HeyGen configuration',
    );
  }
  const encryptedApiKey = nextDbApiKey
    ? encryptSecret(nextDbApiKey, config.secretMasterKey)
    : '';

  let nextDbBaseUrl = existingRow?.base_url?.trim() || '';
  if (input.baseUrl !== undefined) {
    const trimmedBase = input.baseUrl.trim();
    nextDbBaseUrl = trimmedBase ? validateHeyGenBaseUrl(trimmedBase) : '';
  }

  const nextModel =
    input.defaultModel !== undefined
      ? normalizeModel(input.defaultModel)
      : eff.defaultModel;
  const nextResolution =
    input.defaultResolution !== undefined
      ? normalizeResolution(input.defaultResolution)
      : eff.defaultResolution;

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
  ).run(
    HEYGEN_PROVIDER_KEY,
    encryptedApiKey,
    nextDbBaseUrl,
    nextModel,
    nextResolution,
    now,
  );

  return getHeyGenConfig();
}

export function clearHeyGenConfig(): HeyGenConfigView {
  db.prepare('DELETE FROM provider_configs WHERE provider = ?').run(
    HEYGEN_PROVIDER_KEY,
  );
  return getHeyGenConfig();
}

interface ParsedV3Error {
  code: string;
  message: string;
  requestId?: string;
  retryAfterSec?: number;
  docUrl?: string;
}

function parseRetryAfterHeader(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const num = Number(headerVal);
  if (Number.isFinite(num) && num >= 0) return num;
  const ts = Date.parse(headerVal);
  if (Number.isFinite(ts)) {
    return Math.max(0, Math.ceil((ts - Date.now()) / 1000));
  }
  return undefined;
}

const HEYGEN_MAX_429_RETRIES = 2;

function heygenPollStatusLabel(status: string): string {
  if (status === 'pending' || status === 'waiting') return '排队中';
  if (status === 'processing' || status === 'running') return '渲染中';
  if (status === 'completed') return '已完成';
  if (status === 'failed') return '失败';
  if (!status) return '处理中';
  return '处理中';
}

function chineseHeyGenQueryFailure(status: number): string {
  if (status === 429) return '暂时无法查询 HeyGen 账号状态：请求过于频繁，请稍后再试。';
  if (status === 402) return '暂时无法查询 HeyGen 账号状态：账户余额或积分不足。';
  if (status >= 500) return '暂时无法查询 HeyGen 账号状态：HeyGen 服务暂时不可用。';
  return '暂时无法查询 HeyGen 账号状态，请稍后重试。';
}

function compute429RetryWaitMs(
  retryAfterSec: number | undefined,
  attempt: number,
): number {
  const rawDelayMs =
    retryAfterSec !== undefined ? retryAfterSec * 1000 : 250 * (attempt + 1);
  return Math.max(0, Math.min(rawDelayMs, 2000, config.heygenTimeoutMs));
}

async function parseHeyGenErrorResponse(resp: Response): Promise<ParsedV3Error> {
  const headerReqId = resp.headers.get('x-heygen-request-id') || undefined;
  const retryAfterSec = parseRetryAfterHeader(resp.headers.get('retry-after'));
  let rawText = '';
  try {
    rawText = await resp.text();
  } catch {
    return {
      code: `http_${resp.status}`,
      message: `HeyGen HTTP ${resp.status}`,
      requestId: headerReqId,
      retryAfterSec,
    };
  }

  try {
    const parsed = JSON.parse(rawText) as {
      error?: {
        code?: string;
        message?: string;
        doc_url?: string;
        request_id?: string;
      };
      code?: string;
      message?: string;
    };
    const errObj = parsed.error;
    return {
      code: errObj?.code || parsed.code || `http_${resp.status}`,
      message:
        errObj?.message ||
        parsed.message ||
        rawText.slice(0, 300) ||
        `HeyGen HTTP ${resp.status}`,
      requestId: errObj?.request_id || headerReqId,
      retryAfterSec,
      docUrl: errObj?.doc_url,
    };
  } catch {
    return {
      code: `http_${resp.status}`,
      message: rawText.slice(0, 300) || `HeyGen HTTP ${resp.status}`,
      requestId: headerReqId,
      retryAfterSec,
    };
  }
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function normalizeBillingType(raw: unknown): HeyGenBillingType {
  if (typeof raw !== 'string') return 'unknown';
  const v = raw.trim().toLowerCase();
  if (v === 'wallet' || v === 'subscription' || v === 'usage_based') {
    return v;
  }
  return 'unknown';
}

function isTimestampExpired(expiresAt?: string | null): boolean {
  if (!expiresAt) return false;
  const trimmed = String(expiresAt).trim();
  if (!trimmed) return false;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    const ms = num < 1e12 ? num * 1000 : num;
    return ms <= Date.now();
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return false;
  return parsed <= Date.now();
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function extractValidV3DataPayload(
  payload: unknown,
): Record<string, unknown> | undefined {
  const root = asRecord(payload);
  if (!root) return undefined;
  if ('data' in root) {
    const inner = asRecord(root.data);
    if (!inner || Object.keys(inner).length === 0) {
      return undefined;
    }
    return inner;
  }
  if (Object.keys(root).length === 0) {
    return undefined;
  }
  return root;
}

function hasRecognizedUserFields(
  data: Record<string, unknown>,
  account: HeyGenAccountSummary,
): boolean {
  if (account.billingType !== 'unknown') return true;
  if (
    account.username !== undefined ||
    account.email !== undefined ||
    account.firstName !== undefined ||
    account.lastName !== undefined
  ) {
    return true;
  }
  return (
    'billing_type' in data ||
    'billing' in data ||
    'account_type' in data ||
    'wallet' in data ||
    'subscription' in data ||
    'credits' in data ||
    'usage_based' in data
  );
}

function hasRecognizedKeyFields(
  data: Record<string, unknown>,
  keyInfo: HeyGenKeyInfo,
): boolean {
  return (
    keyInfo.name !== undefined ||
    keyInfo.scopeMode !== undefined ||
    keyInfo.scopes !== undefined ||
    'expires_at' in data
  );
}

function parseUserAccountSummary(payload: Record<string, unknown>): HeyGenAccountSummary {
  const data = asRecord(payload.data) ?? payload;

  const wallet = asRecord(data.wallet);
  const subscription = asRecord(data.subscription);
  const subscriptionCredits = asRecord(subscription?.credits);
  const topCredits = asRecord(data.credits);
  const credits = subscriptionCredits ?? topCredits;
  const premiumCreditsObj =
    asRecord(subscriptionCredits?.premium_credits) ??
    asRecord(topCredits?.premium_credits);
  const addOnCreditsObj =
    asRecord(subscriptionCredits?.add_on_credits) ??
    asRecord(topCredits?.add_on_credits);
  const usageBased = asRecord(data.usage_based);
  const billing = asRecord(data.billing);

  let billingType = normalizeBillingType(
    data.billing_type ?? billing?.type ?? data.account_type,
  );

  const walletBalanceUsd = toFiniteNumber(
    wallet?.remaining_balance ??
      wallet?.balance_usd ??
      wallet?.balance ??
      data.wallet_balance_usd ??
      data.wallet_balance ??
      data.balance_usd ??
      data.balance,
  );
  const walletCurrency =
    (typeof data.wallet_currency === 'string' && data.wallet_currency) ||
    (typeof wallet?.currency === 'string' && wallet.currency) ||
    (walletBalanceUsd !== null ? 'USD' : null);

  const subscriptionPlan =
    (typeof subscription?.plan === 'string' && subscription.plan) ||
    (typeof data.subscription_plan === 'string' && data.subscription_plan) ||
    (typeof data.plan === 'string' && data.plan) ||
    null;

  const premiumCreditsRemaining = toFiniteNumber(
    premiumCreditsObj?.remaining ??
      subscription?.premium_credits_remaining ??
      data.premium_credits_remaining ??
      credits?.premium_remaining ??
      credits?.remaining ??
      data.remaining_credits,
  );
  const premiumCreditsResetsAt = toFiniteNumber(
    premiumCreditsObj?.resets_at ??
      subscription?.premium_credits_resets_at ??
      data.premium_credits_resets_at ??
      credits?.resets_at,
  );
  const addOnCreditsRemaining = toFiniteNumber(
    addOnCreditsObj?.remaining ??
      subscription?.add_on_credits_remaining ??
      data.add_on_credits_remaining ??
      credits?.add_on_remaining,
  );

  const usageSpendingUsd = toFiniteNumber(
    usageBased?.spending_current_usd ??
      usageBased?.spending_usd ??
      data.usage_spending_usd,
  );
  const usageCapUsd = toFiniteNumber(
    usageBased?.spending_cap_usd ??
      usageBased?.cap_usd ??
      data.usage_cap_usd,
  );

  if (billingType === 'unknown') {
    if (walletBalanceUsd !== null) billingType = 'wallet';
    else if (
      premiumCreditsRemaining !== null ||
      addOnCreditsRemaining !== null ||
      subscriptionPlan !== null
    ) {
      billingType = 'subscription';
    } else if (usageCapUsd !== null || usageSpendingUsd !== null) {
      billingType = 'usage_based';
    }
  }

  return {
    username: typeof data.username === 'string' ? data.username : undefined,
    email: typeof data.email === 'string' ? data.email : undefined,
    firstName:
      typeof data.first_name === 'string' ? data.first_name : undefined,
    lastName: typeof data.last_name === 'string' ? data.last_name : undefined,
    billingType,
    walletBalanceUsd,
    walletCurrency,
    subscriptionPlan,
    premiumCreditsRemaining,
    premiumCreditsResetsAt,
    addOnCreditsRemaining,
    usageSpendingUsd,
    usageCapUsd,
  };
}

function parseKeyInfo(payload: Record<string, unknown>): HeyGenKeyInfo {
  const data =
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>)
      : payload;

  return {
    name: typeof data.name === 'string' ? data.name : undefined,
    scopeMode:
      typeof data.scope_mode === 'string' ? data.scope_mode : undefined,
    scopes: Array.isArray(data.scopes)
      ? data.scopes.filter((s): s is string => typeof s === 'string')
      : undefined,
    expiresAt:
      typeof data.expires_at === 'string' || typeof data.expires_at === 'number'
        ? String(data.expires_at)
        : null,
  };
}

interface EndpointQueryResult {
  ok: boolean;
  status: number;
  requestId?: string;
  data?: Record<string, unknown>;
  error?: ParsedV3Error;
  networkError?: string;
}

async function fetchHeyGenV3Json(
  url: string,
  apiKey: string,
): Promise<EndpointQueryResult> {
  try {
    const requestTimeoutMs = Math.min(15_000, config.heygenTimeoutMs);
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Api-Key': apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const headerReqId = resp.headers.get('x-heygen-request-id') || undefined;
    if (!resp.ok) {
      const err = await parseHeyGenErrorResponse(resp);
      return {
        ok: false,
        status: resp.status,
        requestId: err.requestId || headerReqId,
        error: err,
      };
    }

    const text = await resp.text();
    try {
      const parsed: unknown = JSON.parse(text);
      const json = asRecord(parsed);
      if (!json) {
        return {
          ok: false,
          status: resp.status,
          requestId: headerReqId,
          error: {
            code: 'invalid_response',
            message: 'HeyGen returned non-object JSON response',
            requestId: headerReqId,
          },
        };
      }
      return {
        ok: true,
        status: resp.status,
        requestId: headerReqId,
        data: json,
      };
    } catch {
      return {
        ok: false,
        status: resp.status,
        requestId: headerReqId,
        error: {
          code: 'malformed_json',
          message: 'HeyGen returned malformed JSON response',
          requestId: headerReqId,
        },
      };
    }
  } catch (err) {
    const baseMsg = err instanceof Error ? err.message : String(err);
    const cause =
      err instanceof Error && err.cause && typeof err.cause === 'object'
        ? (err.cause as { code?: string; message?: string })
        : undefined;
    const causeDetail = [cause?.code, cause?.message].filter(Boolean).join(': ');
    const detail = causeDetail ? `${baseMsg} (${causeDetail})` : baseMsg;
    return {
      ok: false,
      status: 0,
      networkError: `${detail}。请检查网络连接；如使用代理软件，请确认已开启系统代理（或 TUN 模式）后重启工作台重试。`,
    };
  }
}

export async function getHeyGenStatus(override?: {
  apiKey?: string;
  baseUrl?: string;
}): Promise<HeyGenStatusResponse> {
  const checkedAt = new Date().toISOString();
  const savedView = getHeyGenConfig();
  const eff = getEffectiveHeyGenConfig();

  const apiKey =
    override?.apiKey !== undefined ? validateHeyGenApiKey(override.apiKey) : eff.apiKey;
  const baseUrl =
    override?.baseUrl !== undefined && override.baseUrl.trim() !== ''
      ? validateHeyGenBaseUrl(override.baseUrl)
      : eff.baseUrl;

  if (!apiKey) {
    return {
      status: 'unconfigured',
      loggedIn: false,
      readyToGenerate: false,
      message: '尚未配置 HeyGen API Key，请先填写并保存配置。',
      checkedAt,
      config: savedView,
    };
  }

  const [meRes, keyRes] = await Promise.all([
    fetchHeyGenV3Json(`${baseUrl}/v3/users/me`, apiKey),
    fetchHeyGenV3Json(`${baseUrl}/v3/api_keys/self`, apiKey),
  ]);

  const requestId = meRes.requestId || keyRes.requestId;

  if (meRes.status === 401 || keyRes.status === 401) {
    const err = meRes.status === 401 ? meRes.error : keyRes.error;
    return {
      status: 'invalid_or_expired',
      loggedIn: false,
      readyToGenerate: false,
      message: 'HeyGen API Key 无效或已过期（HTTP 401）。',
      errorCode: err?.code || 'unauthorized',
      requestId: err?.requestId || requestId,
      checkedAt,
      config: savedView,
    };
  }

  if (meRes.status === 403 || keyRes.status === 403) {
    const err = meRes.status === 403 ? meRes.error : keyRes.error;
    return {
      status: 'forbidden',
      loggedIn: false,
      readyToGenerate: false,
      message: 'HeyGen API Key 权限不足或被拒绝访问（HTTP 403）。',
      errorCode: err?.code || 'forbidden',
      requestId: err?.requestId || requestId,
      checkedAt,
      config: savedView,
    };
  }

  if (!meRes.ok || !keyRes.ok) {
    const failed = !meRes.ok ? meRes : keyRes;
    const errCode =
      failed.error?.code ||
      (failed.status === 429
        ? 'rate_limited'
        : failed.networkError
          ? 'network_error'
          : `http_${failed.status || 'error'}`);
    const retryNote =
      failed.error?.retryAfterSec !== undefined
        ? `请在 ${failed.error.retryAfterSec} 秒后重试。`
        : '';
    const upstreamText = failed.error?.message || failed.networkError || '';
    if (upstreamText) {
      console.warn(`[heygen] account query failed: ${upstreamText}`);
    }
    return {
      status: 'query_failed',
      loggedIn: false,
      readyToGenerate: false,
      message: `${chineseHeyGenQueryFailure(failed.status)}${retryNote}`,
      technicalDetail: upstreamText || undefined,
      errorCode: errCode,
      requestId: failed.requestId || requestId,
      checkedAt,
      config: savedView,
    };
  }

  if (!meRes.data || !keyRes.data) {
    return {
      status: 'query_failed',
      loggedIn: false,
      readyToGenerate: false,
      message: 'HeyGen 返回了空的或非对象 JSON 响应。',
      errorCode: 'invalid_response',
      requestId,
      checkedAt,
      config: savedView,
    };
  }

  const meData = extractValidV3DataPayload(meRes.data);
  const keyData = extractValidV3DataPayload(keyRes.data);
  if (!meData || !keyData) {
    return {
      status: 'query_failed',
      loggedIn: false,
      readyToGenerate: false,
      message: 'HeyGen 返回了空的或无效的账号/密钥数据（缺少 data 字段）。',
      errorCode: 'invalid_response',
      requestId,
      checkedAt,
      config: savedView,
    };
  }

  const account = parseUserAccountSummary(meRes.data);
  const apiKeyInfo = parseKeyInfo(keyRes.data);

  if (
    !hasRecognizedUserFields(meData, account) ||
    !hasRecognizedKeyFields(keyData, apiKeyInfo)
  ) {
    return {
      status: 'query_failed',
      loggedIn: false,
      readyToGenerate: false,
      message: 'HeyGen 返回了无法识别的账号或 API Key 响应结构。',
      errorCode: 'invalid_response',
      requestId,
      checkedAt,
      config: savedView,
    };
  }

  if (isTimestampExpired(apiKeyInfo.expiresAt)) {
    return {
      status: 'invalid_or_expired',
      loggedIn: false,
      readyToGenerate: false,
      message: `HeyGen API Key 已于 ${apiKeyInfo.expiresAt} 过期。`,
      errorCode: 'api_key_expired',
      requestId,
      checkedAt,
      config: savedView,
      account,
      apiKeyInfo,
    };
  }

  if (apiKeyInfo.scopeMode?.toLowerCase() === 'read_only') {
    return {
      status: 'authenticated_read_only',
      loggedIn: true,
      readyToGenerate: false,
      message: '已连接 HeyGen，但当前 API Key 为只读模式（read_only），无法发起视频生成。',
      requestId,
      checkedAt,
      config: savedView,
      account,
      apiKeyInfo,
    };
  }

  let hasBalance = true;
  if (account.billingType === 'wallet') {
    hasBalance = (account.walletBalanceUsd ?? 0) > 0;
  } else if (account.billingType === 'subscription') {
    const totalCredits =
      (account.premiumCreditsRemaining ?? 0) +
      (account.addOnCreditsRemaining ?? 0);
    hasBalance = totalCredits > 0;
  } else if (account.billingType === 'usage_based') {
    if (account.usageCapUsd !== null && account.usageCapUsd !== undefined) {
      hasBalance = (account.usageSpendingUsd ?? 0) < account.usageCapUsd;
    }
  }

  if (!hasBalance) {
    return {
      status: 'insufficient_balance',
      loggedIn: true,
      readyToGenerate: false,
      message: 'HeyGen 账号已登录，但可用余额或积分已耗尽，请充值后再试。',
      errorCode: 'insufficient_balance',
      requestId,
      checkedAt,
      config: savedView,
      account,
      apiKeyInfo,
    };
  }

  return {
    status: 'authenticated',
    loggedIn: true,
    readyToGenerate: true,
    message: 'HeyGen 凭证有效，账户状态与额度正常，可用于数字人视频生成。',
    requestId,
    checkedAt,
    config: savedView,
    account,
    apiKeyInfo,
  };
}

export async function verifyHeyGenCredentials(override?: {
  apiKey?: string;
  baseUrl?: string;
}): Promise<HeyGenStatusResponse> {
  return getHeyGenStatus(override);
}

export async function getHeyGenPreflight(params?: {
  durationSec?: number;
  clipDurations?: number[];
  model?: HeyGenAvatarModel;
  resolution?: HeyGenResolution;
}): Promise<HeyGenPreflightResponse> {
  const eff = getEffectiveHeyGenConfig();
  const model = normalizeModel(params?.model ?? eff.defaultModel);
  const resolution = normalizeResolution(
    params?.resolution ?? eff.defaultResolution,
  );
  const clipList =
    Array.isArray(params?.clipDurations) && params.clipDurations.length > 0
      ? params.clipDurations.map((d) => Number(d))
      : null;
  const rawDurationSec = clipList
    ? clipList.reduce((sum, d) => sum + (Number.isFinite(d) && d > 0 ? d : 0), 0)
    : params?.durationSec !== undefined
      ? Number(params.durationSec)
      : 5;

  const minSec = HEYGEN_USAGE_SPEC.clipDurationRangeSec.min;
  const maxSec = HEYGEN_USAGE_SPEC.clipDurationRangeSec.max;

  const invalidClips = clipList
    ? clipList
        .map((d, idx) => ({ idx: idx + 1, d }))
        .filter(({ d }) => !Number.isFinite(d) || d < minSec || d > maxSec)
    : [];

  const validDuration = clipList
    ? invalidClips.length === 0
    : Number.isFinite(rawDurationSec) &&
      rawDurationSec >= minSec &&
      rawDurationSec <= maxSec;

  const estimatedDurationSec = clipList
    ? clipList.reduce(
        (sum, d) => sum + (Number.isFinite(d) && d > 0 ? Math.ceil(d) : 0),
        0,
      )
    : Number.isFinite(rawDurationSec) && rawDurationSec > 0
      ? Math.ceil(rawDurationSec)
      : 0;

  const modelSpec =
    HEYGEN_USAGE_SPEC.models.find((m) => m.model === model) ||
    HEYGEN_USAGE_SPEC.models[0];
  const creditsPerSec =
    resolution === '2k'
      ? modelSpec.creditsPerSec2k
      : modelSpec.creditsPerSec1080p;
  const usdPerSec =
    resolution === '2k' ? modelSpec.usdPerSec2k : modelSpec.usdPerSec1080p;

  const estimatedCredits = Math.round(estimatedDurationSec * creditsPerSec);
  const estimatedUsd =
    Math.round(estimatedDurationSec * usdPerSec * 10000) / 10000;

  const statusSummary = await getHeyGenStatus();
  const blockers: string[] = [];
  const warnings: string[] = [];

  const statusBlockers: Partial<Record<HeyGenAuthStatus, string>> = {
    unconfigured: '尚未配置 HeyGen API Key，无法使用直连通道生成视频。',
    invalid_or_expired: 'HeyGen API Key 无效或已过期，请更新配置后重试。',
    forbidden: 'HeyGen API Key 权限不足（403 Forbidden）。',
    query_failed: statusSummary.message,
    authenticated_read_only:
      '当前 HeyGen API Key 为 read_only 只读权限，无法提交视频生成任务。',
    insufficient_balance: '当前 HeyGen 账户余额或剩余积分为 0，无法生成视频。',
  };

  const authBlocker = statusBlockers[statusSummary.status];
  if (authBlocker) {
    blockers.push(authBlocker);
  }

  if (!validDuration) {
    if (clipList && invalidClips.length > 0) {
      const detail = invalidClips
        .map(
          ({ idx, d }) =>
            `第 ${idx} 段 (${Number.isFinite(d) ? d.toFixed(2) : String(d)}s)`,
        )
        .join('、');
      blockers.push(
        `单段口播音频时长须在 ${minSec}–${maxSec} 秒之间，以下片段超出范围：${detail}。`,
      );
    } else {
      blockers.push(
        `单段口播音频时长须在 ${minSec}–${maxSec} 秒之间（当前 ${Number.isFinite(rawDurationSec) ? rawDurationSec.toFixed(2) : String(rawDurationSec)}s）。`,
      );
    }
  }

  if (statusSummary.status === 'authenticated' && statusSummary.account) {
    const acc = statusSummary.account;
    if (
      acc.billingType === 'wallet' &&
      acc.walletBalanceUsd !== null &&
      acc.walletBalanceUsd !== undefined &&
      acc.walletBalanceUsd < estimatedUsd
    ) {
      blockers.push(
        `当前钱包余额（$${acc.walletBalanceUsd.toFixed(4)}）低于本次预估费用（$${estimatedUsd.toFixed(4)}）。`,
      );
    } else if (acc.billingType === 'subscription') {
      const totalCredits =
        (acc.premiumCreditsRemaining ?? 0) + (acc.addOnCreditsRemaining ?? 0);
      if (totalCredits < estimatedCredits) {
        blockers.push(
          `当前剩余积分（${totalCredits}）低于本次预估消耗（${estimatedCredits} 积分）。`,
        );
      }
      if (acc.subscriptionPlan?.toLowerCase().includes('free')) {
        warnings.push('当前为免费订阅方案，生成结果可能带有 HeyGen 水印或分辨率受限。');
      }
    } else if (
      acc.billingType === 'usage_based' &&
      acc.usageCapUsd !== null &&
      acc.usageCapUsd !== undefined
    ) {
      const remainingUsd = acc.usageCapUsd - (acc.usageSpendingUsd ?? 0);
      if (remainingUsd < estimatedUsd) {
        blockers.push(
          `当前用量上限剩余额度（$${Math.max(0, remainingUsd).toFixed(4)}）低于本次预估费用（$${estimatedUsd.toFixed(4)}）。`,
        );
      }
    }
  }

  if (validDuration && estimatedDurationSec > rawDurationSec) {
    warnings.push(
      `时长 ${rawDurationSec.toFixed(2)}s 将按整秒向上取整为 ${estimatedDurationSec}s 计费。`,
    );
  }
  warnings.push(HEYGEN_USAGE_SPEC.shortClipToleranceNote);

  return {
    ready: blockers.length === 0 && statusSummary.readyToGenerate,
    status: statusSummary.status,
    warnings,
    blockers,
    estimatedDurationSec,
    estimatedCredits,
    estimatedUsd,
    model,
    resolution,
    statusSummary,
    usageSpec: HEYGEN_USAGE_SPEC,
  };
}

interface ProviderJobRow {
  cache_key: string;
  provider: string;
  provider_job_id: string;
  status: string;
  video_url: string | null;
}

async function parseHeyGenJsonSuccess<T extends Record<string, unknown>>(
  resp: Response,
  contextLabel: string,
): Promise<T> {
  const requestId = resp.headers.get('x-heygen-request-id') || undefined;
  let text = '';
  try {
    text = await resp.text();
  } catch (err) {
    throw new HeyGenApiError(
      502,
      'malformed_json',
      `Failed to read JSON response body from HeyGen ${contextLabel}: ${err instanceof Error ? err.message : String(err)}`,
      { requestId },
    );
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HeyGenApiError(
        502,
        'malformed_json',
        `HeyGen ${contextLabel} returned non-object JSON response`,
        { requestId },
      );
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof HeyGenApiError) throw err;
    throw new HeyGenApiError(
      502,
      'malformed_json',
      `HeyGen ${contextLabel} returned malformed JSON response (HTTP ${resp.status})`,
      { requestId },
    );
  }
}

async function uploadHeyGenV3Asset(params: {
  baseUrl: string;
  apiKey: string;
  filePath: string;
  mimeType: string;
  fileName: string;
}): Promise<string> {
  const bytes = fs.readFileSync(params.filePath);
  let resp!: Response;

  for (let attempt = 0; attempt <= HEYGEN_MAX_429_RETRIES; attempt += 1) {
    const form = new FormData();
    form.append(
      'file',
      new Blob([bytes], { type: params.mimeType || 'application/octet-stream' }),
      params.fileName,
    );

    try {
      resp = await fetch(`${params.baseUrl}/v3/assets`, {
        method: 'POST',
        headers: {
          'X-Api-Key': params.apiKey,
        },
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new HeyGenApiError(
        502,
        'heygen_asset_upload_network_error',
        `Failed to upload asset to HeyGen: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (resp.status === 429) {
      const err = await parseHeyGenErrorResponse(resp);
      if (attempt < HEYGEN_MAX_429_RETRIES) {
        const waitMs = compute429RetryWaitMs(err.retryAfterSec, attempt);
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        continue;
      }
      throw new HeyGenApiError(429, err.code, err.message, {
        requestId: err.requestId,
        retryAfterSec: err.retryAfterSec,
        docUrl: err.docUrl,
      });
    }

    if (!resp.ok) {
      const err = await parseHeyGenErrorResponse(resp);
      throw new HeyGenApiError(resp.status, err.code, err.message, {
        requestId: err.requestId,
        retryAfterSec: err.retryAfterSec,
        docUrl: err.docUrl,
      });
    }

    break;
  }

  const json = await parseHeyGenJsonSuccess<{
    data?: { asset_id?: string; id?: string };
    asset_id?: string;
    id?: string;
  }>(resp, '/v3/assets');
  const assetId = json.data?.asset_id || json.data?.id || json.asset_id || json.id;
  if (!assetId) {
    throw new HeyGenApiError(
      502,
      'missing_asset_id',
      'HeyGen /v3/assets did not return an asset_id',
      { requestId: resp.headers.get('x-heygen-request-id') || undefined },
    );
  }
  return assetId;
}

const inFlightDirectJobs = new Map<
  string,
  Promise<{ provider: string; providerJobId: string }>
>();
const inFlightDirectOutputPaths = new Map<string, string>();

export async function generateHeyGenDirectAvatarClip(params: {
  cacheKey: string;
  portraitPath: string;
  portraitMimeType: string;
  portraitName?: string;
  audioSlicePath: string;
  durationSec: number;
  outputPath: string;
  model?: HeyGenAvatarModel;
  resolution?: HeyGenResolution;
  motionPrompt?: string;
  existingImageAssetId?: string;
  onImageAssetIdResolved?: (assetId: string) => void;
  onProgress?: (event: { stage: string; clipProgress: number; detail: string }) => void;
}): Promise<{ provider: string; providerJobId: string }> {
  const eff = getEffectiveHeyGenConfig();
  if (!eff.apiKey) {
    throw new HeyGenApiError(
      400,
      'heygen_unconfigured',
      '尚未配置 HeyGen API Key，无法使用 heygen-direct 通道。',
    );
  }

  if (!params.portraitMimeType.startsWith('image/')) {
    throw new HeyGenApiError(
      400,
      'invalid_portrait_type',
      `HeyGen Avatar 6 需要图片格式肖像（当前为 ${params.portraitMimeType}）。`,
    );
  }

  if (
    !Number.isFinite(params.durationSec) ||
    params.durationSec < HEYGEN_USAGE_SPEC.clipDurationRangeSec.min ||
    params.durationSec > HEYGEN_USAGE_SPEC.clipDurationRangeSec.max
  ) {
    throw new HeyGenApiError(
      400,
      'invalid_clip_duration',
      `HeyGen Avatar 6 要求口播片段时长在 ${HEYGEN_USAGE_SPEC.clipDurationRangeSec.min}–${HEYGEN_USAGE_SPEC.clipDurationRangeSec.max} 秒之间（当前 ${params.durationSec.toFixed(2)}s）。`,
    );
  }

  const existingInFlight = inFlightDirectJobs.get(params.cacheKey);
  if (existingInFlight) {
    const sharedOutputPath = inFlightDirectOutputPaths.get(params.cacheKey);
    const res = await existingInFlight;
    if (
      sharedOutputPath &&
      sharedOutputPath !== params.outputPath &&
      fs.existsSync(sharedOutputPath)
    ) {
      fs.mkdirSync(path.dirname(params.outputPath), { recursive: true });
      fs.copyFileSync(sharedOutputPath, params.outputPath);
    }
    return res;
  }

  const jobPromise = runHeyGenDirectAvatarClip(params, eff);
  inFlightDirectJobs.set(params.cacheKey, jobPromise);
  inFlightDirectOutputPaths.set(params.cacheKey, params.outputPath);
  try {
    return await jobPromise;
  } finally {
    if (inFlightDirectJobs.get(params.cacheKey) === jobPromise) {
      inFlightDirectJobs.delete(params.cacheKey);
      inFlightDirectOutputPaths.delete(params.cacheKey);
    }
  }
}

async function runHeyGenDirectAvatarClip(
  params: {
    cacheKey: string;
    portraitPath: string;
    portraitMimeType: string;
    portraitName?: string;
    audioSlicePath: string;
    durationSec: number;
    outputPath: string;
    model?: HeyGenAvatarModel;
    resolution?: HeyGenResolution;
    motionPrompt?: string;
    existingImageAssetId?: string;
    onImageAssetIdResolved?: (assetId: string) => void;
    onProgress?: (event: { stage: string; clipProgress: number; detail: string }) => void;
  },
  eff: EffectiveHeyGenConfig,
): Promise<{ provider: string; providerJobId: string }> {
  const model = normalizeModel(params.model ?? eff.defaultModel);
  const resolution = normalizeResolution(
    params.resolution ?? eff.defaultResolution,
  );

  const existingJob = db
    .prepare(
      `SELECT * FROM provider_jobs
       WHERE provider = ? AND cache_key = ?`,
    )
    .get(HEYGEN_DIRECT_JOB_PROVIDER, params.cacheKey) as
    | ProviderJobRow
    | undefined;

  let videoId =
    existingJob &&
    existingJob.provider_job_id &&
    (existingJob.status === 'pending' ||
      existingJob.status === 'processing' ||
      existingJob.status === 'submitted')
      ? existingJob.provider_job_id
      : '';

  if (!videoId) {
    const portraitFileName =
      params.portraitName || path.basename(params.portraitPath) || 'portrait.png';
    let usedExistingImageAssetId = Boolean(params.existingImageAssetId?.trim());
    let imageAssetId = params.existingImageAssetId?.trim() || '';
    if (!imageAssetId) {
      params.onProgress?.({
        stage: 'upload_portrait',
        clipProgress: 22,
        detail: '正在上传形象到 HeyGen',
      });
      imageAssetId = await uploadHeyGenV3Asset({
        baseUrl: eff.baseUrl,
        apiKey: eff.apiKey,
        filePath: params.portraitPath,
        mimeType: params.portraitMimeType,
        fileName: portraitFileName,
      });
      params.onImageAssetIdResolved?.(imageAssetId);
    }

    params.onProgress?.({
      stage: 'upload_audio',
      clipProgress: 36,
      detail: '正在上传口播音频到 HeyGen',
    });
    const audioAssetId = await uploadHeyGenV3Asset({
      baseUrl: eff.baseUrl,
      apiKey: eff.apiKey,
      filePath: params.audioSlicePath,
      mimeType: 'audio/wav',
      fileName: 'narration-slice.wav',
    });

    const buildSubmitBody = (imgId: string): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        model,
        reference_images: [{ type: 'asset_id', asset_id: imgId }],
        audio: { type: 'asset_id', asset_id: audioAssetId },
        resolution,
        motion_expressiveness: 'default',
        service_tier: 'default',
      };
      if (params.motionPrompt && params.motionPrompt.trim()) {
        body.motion_prompt = params.motionPrompt.trim();
      }
      return body;
    };

    params.onProgress?.({
      stage: 'submitting',
      clipProgress: 48,
      detail: '正在向 HeyGen 提交生成任务',
    });
    let submitResp!: Response;
    for (let attempt = 0; attempt <= HEYGEN_MAX_429_RETRIES; attempt += 1) {
      try {
        submitResp = await fetch(`${eff.baseUrl}/v3/models/avatars`, {
          method: 'POST',
          headers: {
            'X-Api-Key': eff.apiKey,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(buildSubmitBody(imageAssetId)),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (err) {
        throw new HeyGenApiError(
          502,
          'heygen_submit_network_error',
          `Failed to submit HeyGen avatar job: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // If a cached HeyGen image asset_id expired or was deleted, re-upload once and retry
      if (
        usedExistingImageAssetId &&
        (submitResp.status === 400 || submitResp.status === 404)
      ) {
        usedExistingImageAssetId = false;
        imageAssetId = await uploadHeyGenV3Asset({
          baseUrl: eff.baseUrl,
          apiKey: eff.apiKey,
          filePath: params.portraitPath,
          mimeType: params.portraitMimeType,
          fileName: portraitFileName,
        });
        params.onImageAssetIdResolved?.(imageAssetId);
        attempt -= 1;
        continue;
      }

      if (submitResp.status === 429) {
        const err = await parseHeyGenErrorResponse(submitResp);
        if (attempt < HEYGEN_MAX_429_RETRIES) {
          const waitMs = compute429RetryWaitMs(err.retryAfterSec, attempt);
          if (waitMs > 0) {
            await new Promise((r) => setTimeout(r, waitMs));
          }
          continue;
        }
        throw new HeyGenApiError(429, err.code, err.message, {
          requestId: err.requestId,
          retryAfterSec: err.retryAfterSec,
          docUrl: err.docUrl,
        });
      }

      if (!submitResp.ok) {
        const err = await parseHeyGenErrorResponse(submitResp);
        throw new HeyGenApiError(submitResp.status, err.code, err.message, {
          requestId: err.requestId,
          retryAfterSec: err.retryAfterSec,
          docUrl: err.docUrl,
        });
      }

      break;
    }

    const submitJson = await parseHeyGenJsonSuccess<{
      data?: { video_id?: string; id?: string };
      video_id?: string;
      id?: string;
    }>(submitResp, '/v3/models/avatars');
    videoId =
      submitJson.data?.video_id ||
      submitJson.data?.id ||
      submitJson.video_id ||
      submitJson.id ||
      '';
    if (!videoId) {
      throw new HeyGenApiError(
        502,
        'missing_video_id',
        'HeyGen /v3/models/avatars did not return a video_id',
        {
          requestId: submitResp.headers.get('x-heygen-request-id') || undefined,
        },
      );
    }

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO provider_jobs (
        cache_key, provider, provider_job_id, status, video_url, error_code, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?)
      ON CONFLICT(provider, cache_key) DO UPDATE SET
        provider_job_id = excluded.provider_job_id,
        status = 'pending',
        video_url = NULL,
        error_code = NULL,
        error_message = NULL,
        updated_at = excluded.updated_at`,
    ).run(params.cacheKey, HEYGEN_DIRECT_JOB_PROVIDER, videoId, now, now);
  }

  const deadline = Date.now() + config.heygenTimeoutMs;
  const pollInterval = Math.max(5, config.heygenPollIntervalMs);
  const pollStarted = Date.now();
  let rateLimitRetries = 0;
  let pollCount = 0;

  while (true) {
    let pollResp: Response;
    try {
      pollResp = await fetch(
        `${eff.baseUrl}/v3/videos/${encodeURIComponent(videoId)}`,
        {
          method: 'GET',
          headers: {
            'X-Api-Key': eff.apiKey,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(
            Math.min(15_000, Math.max(50, deadline - Date.now())),
          ),
        },
      );
    } catch (err) {
      if (Date.now() >= deadline) {
        throw new HeyGenApiError(
          504,
          'heygen_poll_timeout',
          `HeyGen polling timed out after network error for job ${videoId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await new Promise((r) =>
        setTimeout(r, Math.min(pollInterval, Math.max(1, deadline - Date.now()))),
      );
      continue;
    }

    if (pollResp.status === 404) {
      const err = await parseHeyGenErrorResponse(pollResp);
      db.prepare(
        'DELETE FROM provider_jobs WHERE provider = ? AND cache_key = ?',
      ).run(HEYGEN_DIRECT_JOB_PROVIDER, params.cacheKey);
      throw new HeyGenApiError(404, err.code || 'heygen_video_not_found', err.message, {
        requestId: err.requestId,
        docUrl: err.docUrl,
      });
    }

    if (pollResp.status === 401 || pollResp.status === 403 || pollResp.status === 402) {
      const err = await parseHeyGenErrorResponse(pollResp);
      throw new HeyGenApiError(pollResp.status, err.code, err.message, {
        requestId: err.requestId,
        docUrl: err.docUrl,
      });
    }

    if (pollResp.status === 429) {
      const err = await parseHeyGenErrorResponse(pollResp);
      if (rateLimitRetries >= HEYGEN_MAX_429_RETRIES || Date.now() >= deadline) {
        throw new HeyGenApiError(429, err.code, err.message, {
          requestId: err.requestId,
          retryAfterSec: err.retryAfterSec,
          docUrl: err.docUrl,
        });
      }
      const waitMs = Math.min(
        compute429RetryWaitMs(err.retryAfterSec, rateLimitRetries),
        Math.max(0, deadline - Date.now()),
      );
      rateLimitRetries += 1;
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      continue;
    }

    if (!pollResp.ok) {
      if (Date.now() >= deadline) {
        const err = await parseHeyGenErrorResponse(pollResp);
        throw new HeyGenApiError(
          504,
          'heygen_poll_timeout',
          `HeyGen polling timed out (last HTTP ${pollResp.status}: ${err.message}) for job ${videoId}`,
          { requestId: err.requestId },
        );
      }
      await new Promise((r) =>
        setTimeout(r, Math.min(pollInterval, Math.max(1, deadline - Date.now()))),
      );
      continue;
    }

    rateLimitRetries = 0;

    const pollJson = await parseHeyGenJsonSuccess<{
      data?: {
        status?: string;
        video_url?: string;
        failure_code?: string;
        failure_message?: string;
        error?: { code?: string; message?: string };
      };
      status?: string;
      video_url?: string;
      failure_code?: string;
      failure_message?: string;
      error?: { code?: string; message?: string };
    }>(pollResp, `/v3/videos/${videoId}`);
    const data = pollJson.data ?? pollJson;
    const status = String(data.status || '').toLowerCase();
    const requestId = pollResp.headers.get('x-heygen-request-id') || undefined;
    pollCount += 1;
    const waitedSec = ((Date.now() - pollStarted) / 1000).toFixed(1);
    const statusLabel = heygenPollStatusLabel(status);
    params.onProgress?.({
      stage: 'polling',
      clipProgress: Math.min(78, 55 + pollCount * 4),
      detail: `HeyGen 任务${statusLabel}，已等待 ${waitedSec} 秒`,
    });

    if (status === 'completed') {
      params.onProgress?.({
        stage: 'downloading',
        clipProgress: 86,
        detail: '正在下载 HeyGen 成片',
      });
      const videoUrl = data.video_url;
      if (!videoUrl) {
        db.prepare(
          'DELETE FROM provider_jobs WHERE provider = ? AND cache_key = ?',
        ).run(HEYGEN_DIRECT_JOB_PROVIDER, params.cacheKey);
        throw new HeyGenApiError(
          502,
          'missing_video_url',
          `HeyGen job ${videoId} completed without video_url`,
          { requestId },
        );
      }

      let videoResp: Response;
      try {
        videoResp = await fetch(videoUrl, {
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        throw new HeyGenApiError(
          502,
          'heygen_video_download_failed',
          `Failed to download HeyGen video ${videoId}: ${err instanceof Error ? err.message : String(err)}`,
          { requestId },
        );
      }

      if (!videoResp.ok || !videoResp.body) {
        throw new HeyGenApiError(
          502,
          'heygen_video_download_failed',
          `Failed to download HeyGen video ${videoId}: HTTP ${videoResp.status}`,
          { requestId },
        );
      }

      const maxVideoBytes = Math.max(
        10 * 1024 * 1024,
        Number(process.env.MAX_PROVIDER_VIDEO_BYTES || 250 * 1024 * 1024),
      );
      const declaredSize = Number(videoResp.headers.get('content-length'));
      if (Number.isFinite(declaredSize) && declaredSize > maxVideoBytes) {
        throw new HeyGenApiError(
          502,
          'heygen_video_too_large',
          `HeyGen video exceeds maximum allowed size (${declaredSize} bytes)`,
          { requestId },
        );
      }

      fs.mkdirSync(path.dirname(params.outputPath), { recursive: true });
      const reader = videoResp.body.getReader();
      const ws = fs.createWriteStream(params.outputPath);
      let downloaded = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            downloaded += value.byteLength;
            if (downloaded > maxVideoBytes) {
              ws.destroy();
              if (fs.existsSync(params.outputPath)) fs.rmSync(params.outputPath, { force: true });
              throw new HeyGenApiError(
                502,
                'heygen_video_too_large',
                'HeyGen video download exceeded maximum allowed size',
                { requestId },
              );
            }
            ws.write(Buffer.from(value));
          }
        }
        await new Promise<void>((resolve, reject) => {
          ws.end(() => resolve());
          ws.on('error', reject);
        });
      } catch (dlErr) {
        ws.destroy();
        if (fs.existsSync(params.outputPath)) fs.rmSync(params.outputPath, { force: true });
        if (dlErr instanceof HeyGenApiError) throw dlErr;
        throw new HeyGenApiError(
          502,
          'heygen_video_download_failed',
          `Failed to write HeyGen video ${videoId}`,
          { requestId },
        );
      }

      db.prepare(
        `UPDATE provider_jobs
         SET status = 'completed', video_url = ?, updated_at = ?
         WHERE provider = ? AND cache_key = ?`,
      ).run(
        videoUrl,
        new Date().toISOString(),
        HEYGEN_DIRECT_JOB_PROVIDER,
        params.cacheKey,
      );

      return {
        provider: model,
        providerJobId: videoId,
      };
    }

    if (status === 'failed' || status === 'cancelled') {
      const errCode =
        data.error?.code || data.failure_code || `heygen_video_${status}`;
      const errMsg =
        data.error?.message ||
        data.failure_message ||
        `HeyGen video job ${videoId} ${status}`;
      db.prepare(
        'DELETE FROM provider_jobs WHERE provider = ? AND cache_key = ?',
      ).run(HEYGEN_DIRECT_JOB_PROVIDER, params.cacheKey);
      throw new HeyGenApiError(502, errCode, errMsg, { requestId });
    }

    if (Date.now() >= deadline) {
      throw new HeyGenApiError(
        504,
        'heygen_poll_timeout',
        `HeyGen video job ${videoId} did not complete within ${config.heygenTimeoutMs}ms`,
        { requestId },
      );
    }

    await new Promise((r) =>
      setTimeout(r, Math.min(pollInterval, Math.max(1, deadline - Date.now()))),
    );
  }
}

export interface HeyGenAvatarSyncResult {
  synced: boolean;
  skipped?: boolean;
  reason?: string;
  heygenAssetId?: string | null;
  heygenAvatarId?: string | null;
  note?: string;
}

export async function syncAvatarProfileToHeyGen(params: {
  name: string;
  primaryImagePath: string;
  primaryImageMimeType: string;
  primaryImageFileName: string;
}): Promise<HeyGenAvatarSyncResult> {
  const eff = getEffectiveHeyGenConfig();
  if (!eff.apiKey) {
    return {
      synced: false,
      skipped: true,
      reason: 'unconfigured',
      note: '尚未配置 HeyGen API Key，已先完成本地归档；配置密钥后点击「Agent 重新配置」即可同步云端。',
    };
  }

  const assetId = await uploadHeyGenV3Asset({
    baseUrl: eff.baseUrl,
    apiKey: eff.apiKey,
    filePath: params.primaryImagePath,
    mimeType: params.primaryImageMimeType,
    fileName: params.primaryImageFileName,
  });

  // Optionally register reusable Photo Avatar via POST /v3/avatars.
  // Avatar 6 direct driving (/v3/models/avatars) already works with assetId alone,
  // so treat /v3/avatars failure as non-fatal and keep heygenAssetId synced.
  let avatarId: string | null = null;
  let note = `已上传至 HeyGen v3 资产库 (${assetId})，可直接驱动 Avatar 6 / Turbo。`;

  try {
    const resp = await fetch(`${eff.baseUrl}/v3/avatars`, {
      method: 'POST',
      headers: {
        'X-Api-Key': eff.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'photo',
        name: params.name,
        file: {
          type: 'asset_id',
          asset_id: assetId,
        },
      }),
      signal: AbortSignal.timeout(30_000),
    });

    if (resp.ok) {
      const json = (await resp.json().catch(() => null)) as
        | {
            data?: { id?: string; avatar_id?: string; avatar_item?: { id?: string } };
            id?: string;
            avatar_id?: string;
          }
        | null;
      avatarId =
        json?.data?.avatar_item?.id ||
        json?.data?.avatar_id ||
        json?.data?.id ||
        json?.avatar_id ||
        json?.id ||
        null;
      if (avatarId) {
        note = `已同步 HeyGen 资产 (${assetId}) 并创建持久化 Photo Avatar (${avatarId})。`;
      }
    } else {
      note = `已同步 HeyGen 资产 (${assetId}) 可直接用于 Avatar 6 驱动（Photo Avatar 注册接口返回 HTTP ${resp.status}，不影响直驱）。`;
    }
  } catch {
    note = `已同步 HeyGen 资产 (${assetId}) 可直接用于 Avatar 6 驱动。`;
  }

  return {
    synced: true,
    heygenAssetId: assetId,
    heygenAvatarId: avatarId,
    note,
  };
}

export interface HeyGenAvatarListItem {
  id: string;
  name: string;
  type: string;
  previewImageUrl: string | null;
  previewVideoUrl: string | null;
  gender: string | null;
}

export async function listHeyGenAvatars(): Promise<{
  avatars: HeyGenAvatarListItem[];
  total: number;
}> {
  const eff = getEffectiveHeyGenConfig();
  if (!eff.apiKey) {
    throw new HeyGenApiError(
      400,
      'unconfigured',
      '尚未配置 HeyGen API Key，无法列出云端形象。',
    );
  }
  const resp = await fetch(`${eff.baseUrl}/v3/avatars`, {
    method: 'GET',
    headers: {
      'X-Api-Key': eff.apiKey,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(Math.min(15_000, config.heygenTimeoutMs)),
  });
  const requestId = resp.headers.get('x-request-id') || undefined;
  if (!resp.ok) {
    throw new HeyGenApiError(
      resp.status >= 400 && resp.status < 600 ? resp.status : 502,
      resp.status === 401 ? 'unauthorized' : `http_${resp.status}`,
      resp.status === 401
        ? 'HeyGen API Key 无效或已过期，请检查配置。'
        : `拉取 HeyGen 形象列表失败（HTTP ${resp.status}）`,
      { requestId },
    );
  }
  const json = (await resp.json().catch(() => null)) as {
    data?: unknown;
    avatars?: unknown;
  } | null;
  const rawList: unknown[] = Array.isArray(json?.data)
    ? json.data
    : Array.isArray((json?.data as { avatars?: unknown } | undefined)?.avatars)
      ? ((json?.data as { avatars: unknown[] }).avatars)
      : Array.isArray(json?.avatars)
        ? json.avatars
        : [];
  const avatars: HeyGenAvatarListItem[] = rawList
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      id: String(item.avatar_id || item.id || ''),
      name: String(item.avatar_name || item.name || item.avatar_id || item.id || '未命名形象'),
      type: String(item.type || item.avatar_type || 'avatar'),
      previewImageUrl:
        typeof item.preview_image_url === 'string'
          ? item.preview_image_url
          : typeof item.image_url === 'string'
            ? item.image_url
            : null,
      previewVideoUrl:
        typeof item.preview_video_url === 'string' ? item.preview_video_url : null,
      gender: typeof item.gender === 'string' ? item.gender : null,
    }))
    .filter((a) => Boolean(a.id));

  return {
    avatars,
    total: avatars.length,
  };
}
