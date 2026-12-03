import React, { useEffect, useState } from 'react';
import { useDrawerFocusTrap } from '../hooks/useDrawerFocusTrap.js';
import type {
  HeyGenAuthStatus,
  HeyGenAvatarModel,
  HeyGenResolution,
  HeyGenStatusResponse,
  HeyGenUsageSpec,
} from '@dh/shared';
import {
  deleteHeyGenConfig,
  formatApiError,
  getHeyGenPreflight,
  getHeyGenStatus,
  updateHeyGenConfig,
  verifyHeyGenConfig,
} from '../api.js';

export interface HeyGenDrawerProps {
  open: boolean;
  status: HeyGenStatusResponse | null;
  usageSpec?: HeyGenUsageSpec | null;
  onClose: () => void;
  onStatusUpdated: (nextStatus: HeyGenStatusResponse) => void;
}

const STATUS_META: Record<
  HeyGenAuthStatus,
  { label: string; pillClass: string; showErrorBanner: boolean }
> = {
  unconfigured: {
    label: '未配置',
    pillClass: 'agent-status-pill heygen-status-pill muted',
    showErrorBanner: false,
  },
  authenticated: {
    label: '已登录 · 就绪',
    pillClass: 'agent-status-pill ok',
    showErrorBanner: false,
  },
  authenticated_read_only: {
    label: '只读权限 (read_only · 不可生成)',
    pillClass: 'agent-status-pill heygen-status-pill warn',
    showErrorBanner: true,
  },
  invalid_or_expired: {
    label: '凭证无效或已失效 (invalid)',
    pillClass: 'agent-status-pill err',
    showErrorBanner: true,
  },
  insufficient_balance: {
    label: '余额或额度不足',
    pillClass: 'agent-status-pill heygen-status-pill warn',
    showErrorBanner: true,
  },
  forbidden: {
    label: '权限受限 (403)',
    pillClass: 'agent-status-pill err',
    showErrorBanner: true,
  },
  query_failed: {
    label: '状态查询失败',
    pillClass: 'agent-status-pill err',
    showErrorBanner: true,
  },
};

function formatResetTime(ts?: number | null): string | null {
  if (ts == null || !Number.isFinite(ts) || ts <= 0) return null;
  const ms = ts > 1e12 ? ts : ts * 1000;
  try {
    return new Date(ms).toLocaleDateString('zh-CN');
  } catch {
    return null;
  }
}

export const HeyGenDrawer: React.FC<HeyGenDrawerProps> = ({
  open,
  status,
  usageSpec,
  onClose,
  onStatusUpdated,
}) => {
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [baseUrlInput, setBaseUrlInput] = useState('https://api.heygen.com');
  const [defaultModel, setDefaultModel] = useState<HeyGenAvatarModel>('heygen-avatar-6-turbo');
  const [defaultResolution, setDefaultResolution] = useState<HeyGenResolution>('1080p');
  const [submitting, setSubmitting] = useState<'save' | 'verify' | 'clear' | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [drawerNotice, setDrawerNotice] = useState<string | null>(null);
  const [localSpec, setLocalSpec] = useState<HeyGenUsageSpec | null>(null);

  useEffect(() => {
    if (!open) return;
    setDrawerError(null);
    setDrawerNotice(null);
  }, [open]);

  useEffect(() => {
    if (!open || !status?.config) return;
    setBaseUrlInput(status.config.baseUrl || 'https://api.heygen.com');
    setDefaultModel(status.config.defaultModel || 'heygen-avatar-6-turbo');
    setDefaultResolution(status.config.defaultResolution || '1080p');
  }, [
    open,
    status?.config?.baseUrl,
    status?.config?.defaultModel,
    status?.config?.defaultResolution,
  ]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    if (!status) {
      getHeyGenStatus()
        .then((st) => {
          if (!cancelled) onStatusUpdated(st);
        })
        .catch((err) => {
          if (!cancelled) setDrawerError(formatApiError(err));
        });
    }
    if (!usageSpec && !localSpec) {
      getHeyGenPreflight()
        .then((pf) => {
          if (!cancelled) {
            setLocalSpec(pf.usageSpec);
            if (!status) onStatusUpdated(pf.statusSummary);
          }
        })
        .catch(() => {
          // keep drawer usable even if preflight fetch fails transiently
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, status, usageSpec, localSpec, onStatusUpdated]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  const drawerRef = useDrawerFocusTrap(open);
  if (!open) return null;

  const isInitialLoading = !status && !drawerError;
  const currentStatus: HeyGenAuthStatus = status?.status ?? 'unconfigured';
  const statusMeta = STATUS_META[currentStatus] ?? STATUS_META.unconfigured;
  const effectiveSpec = usageSpec ?? localSpec;
  const account = status?.account;
  const keyInfo = status?.apiKeyInfo;

  const accountIdentity = account
    ? account.username ||
      account.email ||
      [account.firstName, account.lastName].filter(Boolean).join(' ') ||
      '已认证账户'
    : null;

  const shouldShowErrorBanner = Boolean(drawerError) || statusMeta.showErrorBanner;
  const errorDiagnosticsParts: string[] = [];
  if (drawerError) {
    errorDiagnosticsParts.push(drawerError);
  } else if (status) {
    errorDiagnosticsParts.push(status.message);
    if (status.errorCode) errorDiagnosticsParts.push(`错误码: ${status.errorCode}`);
    if (status.requestId) errorDiagnosticsParts.push(`Request-ID: ${status.requestId}`);
  }

  const handleSaveAndVerify = async () => {
    if (submitting) return;
    setSubmitting('save');
    setDrawerError(null);
    setDrawerNotice(null);
    try {
      const res = await updateHeyGenConfig({
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        baseUrl: baseUrlInput,
        defaultModel,
        defaultResolution,
        verify: true,
      });
      if (res.preservedExistingKey) {
        setDrawerNotice('新 Key 校验失败，已保留原有 Key');
        return;
      }
      setApiKeyInput('');
      setBaseUrlInput(res.status.config.baseUrl || 'https://api.heygen.com');
      onStatusUpdated(res.status);
      if (res.verified) {
        setDrawerNotice('配置已保存并通过在线校验');
      }
    } catch (err) {
      setDrawerError(formatApiError(err));
    } finally {
      setSubmitting(null);
    }
  };

  const handleVerifyOnly = async () => {
    if (submitting) return;
    setSubmitting('verify');
    setDrawerError(null);
    setDrawerNotice(null);
    try {
      const st = await verifyHeyGenConfig({
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        ...(baseUrlInput.trim() ? { baseUrl: baseUrlInput.trim() } : {}),
      });
      onStatusUpdated(st);
      if (st.loggedIn) {
        setDrawerNotice('在线校验完成');
      }
    } catch (err) {
      setDrawerError(formatApiError(err));
    } finally {
      setSubmitting(null);
    }
  };

  const handleClearConfig = async () => {
    if (submitting) return;
    setSubmitting('clear');
    setDrawerError(null);
    setDrawerNotice(null);
    try {
      const res = await deleteHeyGenConfig();
      setApiKeyInput('');
      setBaseUrlInput(res.status.config.baseUrl || 'https://api.heygen.com');
      setDefaultModel(res.status.config.defaultModel || 'heygen-avatar-6-turbo');
      setDefaultResolution(res.status.config.defaultResolution || '1080p');
      onStatusUpdated(res.status);
      setDrawerNotice('已清除数据库中的 HeyGen 凭证配置');
    } catch (err) {
      setDrawerError(formatApiError(err));
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <div
      ref={drawerRef}
      tabIndex={-1}
      className="agent-drawer-backdrop heygen-drawer-backdrop"
      data-testid="heygen-drawer-backdrop"
      data-drawer="heygen"
      role="dialog"
      aria-modal="true"
      aria-label="HeyGen 账号与额度管理"
      onClick={onClose}
    >
      {isInitialLoading ? (
        <div
          className="agent-drawer heygen-drawer"
          data-testid="heygen-drawer-loading"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="heygen-drawer-accent-bar" aria-hidden="true" />
          <div className="agent-drawer-head">
            <div className="agent-drawer-title">
              <span className="heygen-title-dot" aria-hidden="true" />
              <div>
                <h2>HeyGen API v3 · 登录态与配额中心</h2>
                <div className="muted">正在加载账号配置与实时额度...</div>
              </div>
            </div>
            <button
              type="button"
              className="btn-glass btn-sm"
              data-testid="heygen-drawer-close"
              onClick={onClose}
            >
              关闭
            </button>
          </div>
          <div className="agent-drawer-body">
            <div className="drawer-loading-state">正在连接 HeyGen 服务并校验当前凭证，请稍候...</div>
          </div>
        </div>
      ) : (
        <div
          className="agent-drawer heygen-drawer"
          data-testid="heygen-drawer"
          onClick={(e) => e.stopPropagation()}
        >
        <div className="heygen-drawer-accent-bar" aria-hidden="true" />

        <div className="agent-drawer-head">
          <div className="agent-drawer-title">
            <span className="heygen-title-dot" aria-hidden="true" />
            <div>
              <h2>HeyGen API v3 · 登录态与配额中心</h2>
              <div className="muted">
                X-Api-Key 凭证配置 · 实时账户余额 · Avatar 6 计费规范
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn-glass btn-sm"
            data-testid="heygen-drawer-close"
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        {shouldShowErrorBanner ? (
          <div
            className="agent-error-banner"
            data-testid="heygen-error-banner"
            role="alert"
          >
            {errorDiagnosticsParts.join(' · ')}
          </div>
        ) : null}

        {drawerNotice ? (
          <div className="heygen-notice-banner" role="status">
            {drawerNotice}
          </div>
        ) : null}

        <div className="agent-drawer-body">
          {/* R2: Live Status, Balance & Key Info */}
          <div className="agent-result-card">
            <div className="agent-result-head">
              <strong>当前登录态与余额</strong>
              <span
                className={statusMeta.pillClass}
                data-testid="heygen-status-badge"
                data-status={currentStatus}
              >
                {statusMeta.label}
              </span>
            </div>

            <div
              className="heygen-balance-box"
              data-testid="heygen-balance-display"
              data-role="balance"
            >
              {account ? (
                <>
                  <div className="heygen-account-identity">
                    <span className="muted">账号</span>
                    <strong>{accountIdentity}</strong>
                    {account.email && account.username && account.email !== account.username ? (
                      <span className="muted">({account.email})</span>
                    ) : null}
                  </div>
                  <div className="heygen-balance-line">
                    {account.billingType === 'wallet' ? (
                      <span>
                        钱包余额{' '}
                        <strong>
                          ${(account.walletBalanceUsd ?? 0).toFixed(2)}{' '}
                          {(account.walletCurrency || 'usd').toUpperCase()}
                        </strong>
                      </span>
                    ) : account.billingType === 'subscription' ? (
                      <span>
                        订阅方案 <strong>{account.subscriptionPlan || '-'}</strong> · 主额度{' '}
                        <strong>{account.premiumCreditsRemaining ?? 0} 积分</strong>
                        {account.addOnCreditsRemaining != null
                          ? ` · 额外积分 ${account.addOnCreditsRemaining}`
                          : ''}
                        {formatResetTime(account.premiumCreditsResetsAt)
                          ? ` · 重置时间 ${formatResetTime(account.premiumCreditsResetsAt)}`
                          : ''}
                      </span>
                    ) : account.billingType === 'usage_based' ? (
                      <span>
                        按量计费 · 已用{' '}
                        <strong>${(account.usageSpendingUsd ?? 0).toFixed(2)}</strong>
                        {account.usageCapUsd != null
                          ? ` / 上限 $${account.usageCapUsd.toFixed(2)}`
                          : ''}
                      </span>
                    ) : (
                      <span>暂无账户余额数据</span>
                    )}
                  </div>
                </>
              ) : (
                <div className="muted">
                  {currentStatus === 'unconfigured'
                    ? '尚未配置 HeyGen API 凭证，请先在下方引导区获取并保存 X-Api-Key。'
                    : '暂无账户余额数据'}
                </div>
              )}
            </div>

            <div className="heygen-key-meta">
              <div className="heygen-key-row">
                <span className="muted">当前密钥：</span>
                <code data-testid="heygen-masked-key">
                  {status?.config.maskedApiKey || '未保存密钥'}
                </code>
                <span className="heygen-source-tag">
                  来源:{' '}
                  {status?.config.source === 'database'
                    ? '本地数据库'
                    : status?.config.source === 'env'
                      ? '环境变量'
                      : '未配置'}
                </span>
              </div>
              {keyInfo ? (
                <div className="heygen-key-sub muted">
                  {keyInfo.name ? `名称: ${keyInfo.name}` : null}
                  {keyInfo.scopeMode ? ` · 权限模式: ${keyInfo.scopeMode}` : null}
                  {keyInfo.scopes?.length ? ` · Scopes: ${keyInfo.scopes.join(', ')}` : null}
                  {keyInfo.expiresAt ? ` · 过期时间: ${keyInfo.expiresAt}` : null}
                </div>
              ) : null}
            </div>
          </div>

          {/* R1: Guided Login & Configuration */}
          <div className="agent-result-card">
            <div className="agent-result-head">
              <strong>引导登录与凭证配置</strong>
              <a
                className="heygen-link"
                data-testid="heygen-onboarding-link"
                href={
                  effectiveSpec?.apiKeySettingsUrl ||
                  'https://app.heygen.com/developers/api'
                }
                target="_blank"
                rel="noopener noreferrer"
              >
                前往 HeyGen API 设置获取密钥 ↗
              </a>
            </div>

            <ol className="heygen-guide-steps">
              <li>
                点击右上链接登录 HeyGen 开发者控制台（<code>app.heygen.com/developers/api</code>，或点击左下角侧边栏 <code>&lt;/&gt;</code> 图标），生成并复制您的{' '}
                <code>X-Api-Key</code>。
              </li>
              <li>
                注意区分 <strong>API Wallet (Pay-As-You-Go)</strong> 与{' '}
                <strong>Web 网页版订阅</strong>：API 调用消耗 API 钱包美元或 API 订阅积分。
              </li>
              <li>
                密钥仅保存在本地工作台 SQLite 数据库并掩码展示，绝不写入浏览器本地存储。
              </li>
            </ol>

            <div className="heygen-form-grid">
              <label className="param-cell heygen-form-span2">
                <span>HeyGen API Key (X-Api-Key)</span>
                <input
                  type="password"
                  name="heygenApiKey"
                  autoComplete="off"
                  className="glass-input"
                  data-testid="heygen-apikey-input"
                  placeholder="粘贴 HeyGen X-Api-Key（留空则保留已保存密钥）"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                />
              </label>

              <label className="param-cell heygen-form-span2">
                <span>API Base URL（默认官方 v3，可填本地 Mock 地址）</span>
                <input
                  type="url"
                  name="baseUrl"
                  className="glass-input"
                  data-testid="heygen-baseurl-input"
                  placeholder="https://api.heygen.com"
                  value={baseUrlInput}
                  onChange={(e) => setBaseUrlInput(e.target.value)}
                />
              </label>

              <label className="param-cell">
                <span>默认数字人模型</span>
                <select
                  name="defaultModel"
                  className="glass-select"
                  data-testid="heygen-model-select"
                  value={defaultModel}
                  onChange={(e) => setDefaultModel(e.target.value as HeyGenAvatarModel)}
                >
                  <option value="heygen-avatar-6-turbo">Avatar 6 Turbo (快速/高性价比)</option>
                  <option value="heygen-avatar-6">Avatar 6 Standard (旗舰画质)</option>
                </select>
              </label>

              <label className="param-cell">
                <span>默认输出分辨率</span>
                <select
                  name="defaultResolution"
                  className="glass-select"
                  data-testid="heygen-resolution-select"
                  value={defaultResolution}
                  onChange={(e) => setDefaultResolution(e.target.value as HeyGenResolution)}
                >
                  <option value="1080p">1080p (1080×1920)</option>
                  <option value="2k">2K 超清</option>
                </select>
              </label>
            </div>

            <div className="agent-bench-bar">
              <button
                type="button"
                className="btn-glow btn-sm"
                data-testid="heygen-save-verify-btn"
                disabled={Boolean(submitting)}
                onClick={handleSaveAndVerify}
              >
                {submitting === 'save' ? '保存校验中...' : '保存并校验'}
              </button>
              <button
                type="button"
                className="btn-glass btn-sm"
                data-testid="heygen-verify-btn"
                disabled={Boolean(submitting)}
                onClick={handleVerifyOnly}
              >
                {submitting === 'verify' ? '校验中...' : '只校验'}
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm"
                data-testid="heygen-clear-btn"
                disabled={Boolean(submitting)}
                onClick={handleClearConfig}
              >
                {submitting === 'clear' ? '清除中...' : '清除配置'}
              </button>
            </div>
          </div>

          {/* R3: HeyGen API v3 Usage Spec & Pricing Reference */}
          <div
            className="agent-result-card"
            data-testid="heygen-usage-spec-card"
            data-role="usage-spec"
          >
            <div className="agent-result-head">
              <strong>HeyGen 官方使用资料与计费规范</strong>
              {effectiveSpec ? (
                <a
                  className="heygen-link"
                  href={effectiveSpec.docsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  API {effectiveSpec.apiVersion} 文档 ↗
                </a>
              ) : null}
            </div>

            {effectiveSpec ? (
              <>
                <div className="heygen-spec-meta">
                  <span className="param-chip">API {effectiveSpec.apiVersion}</span>
                  <span className="param-chip">鉴权 {effectiveSpec.authHeader}</span>
                  <span className="param-chip">
                    单段时长 {effectiveSpec.clipDurationRangeSec.min}–
                    {effectiveSpec.clipDurationRangeSec.max}s
                  </span>
                </div>
                <div className="heygen-spec-notes">
                  <div>{effectiveSpec.billingRule}</div>
                  <div className="muted">{effectiveSpec.shortClipToleranceNote}</div>
                </div>
                <div className="heygen-spec-table">
                  {effectiveSpec.models.map((m) => (
                    <div key={m.model} className="heygen-spec-row">
                      <strong>{m.label}</strong>
                      <span>
                        1080p: {m.creditsPerSec1080p} 积分/s (${m.usdPerSec1080p}/s)
                      </span>
                      <span>
                        2K: {m.creditsPerSec2k} 积分/s (${m.usdPerSec2k}/s)
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="muted">正在加载 HeyGen API v3 计费与参数规范...</div>
            )}
          </div>
        </div>
      </div>
      )}
    </div>
  );
};
