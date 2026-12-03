import React, { useEffect, useState } from 'react';
import { useDrawerFocusTrap } from '../hooks/useDrawerFocusTrap.js';
import type {
  BreezeCloudAuthStatus,
  BreezeCloudModelId,
  BreezeCloudStatusResponse,
  BreezeCloudUsageSpec,
} from '@dh/shared';
import {
  deleteBreezeCloudConfig,
  formatApiError,
  getBreezeCloudPreflight,
  getBreezeCloudStatus,
  updateBreezeCloudConfig,
  verifyBreezeCloudConfig,
} from '../api.js';

export interface BreezeCloudDrawerProps {
  open: boolean;
  status: BreezeCloudStatusResponse | null;
  usageSpec?: BreezeCloudUsageSpec | null;
  localInstalled?: boolean;
  onClose: () => void;
  onStatusUpdated: (nextStatus: BreezeCloudStatusResponse) => void;
  onOpenLocalDeploy?: () => void;
}

const STATUS_META: Record<
  BreezeCloudAuthStatus,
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
  invalid_or_expired: {
    label: '凭证无效或已禁用 (401)',
    pillClass: 'agent-status-pill err',
    showErrorBanner: true,
  },
  insufficient_balance: {
    label: '账户积分不足 (402)',
    pillClass: 'agent-status-pill heygen-status-pill warn',
    showErrorBanner: true,
  },
  key_budget_exceeded: {
    label: 'Key 独立预算已耗尽',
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

function formatIsoDate(iso?: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return d.toLocaleDateString('zh-CN');
  } catch {
    return iso;
  }
}

export const BreezeCloudDrawer: React.FC<BreezeCloudDrawerProps> = ({
  open,
  status,
  usageSpec,
  localInstalled,
  onClose,
  onStatusUpdated,
  onOpenLocalDeploy,
}) => {
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [baseUrlInput, setBaseUrlInput] = useState('https://api.breeze.blue');
  const [defaultModel, setDefaultModel] = useState<BreezeCloudModelId>('breeze-tts-2');
  const [defaultVoiceId, setDefaultVoiceId] = useState('');
  const [submitting, setSubmitting] = useState<'save' | 'verify' | 'clear' | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [drawerNotice, setDrawerNotice] = useState<string | null>(null);
  const [localSpec, setLocalSpec] = useState<BreezeCloudUsageSpec | null>(null);

  useEffect(() => {
    if (!open) return;
    setDrawerError(null);
    setDrawerNotice(null);
  }, [open]);

  useEffect(() => {
    if (!open || !status?.config) return;
    setBaseUrlInput(status.config.baseUrl || 'https://api.breeze.blue');
    setDefaultModel(status.config.defaultModel || 'breeze-tts-2');
    setDefaultVoiceId(status.config.defaultVoiceId || '');
  }, [
    open,
    status?.config?.baseUrl,
    status?.config?.defaultModel,
    status?.config?.defaultVoiceId,
  ]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    if (!status) {
      getBreezeCloudStatus()
        .then((st) => {
          if (!cancelled) onStatusUpdated(st);
        })
        .catch((err) => {
          if (!cancelled) setDrawerError(formatApiError(err));
        });
    }
    if (!usageSpec && !localSpec) {
      getBreezeCloudPreflight()
        .then((pf) => {
          if (!cancelled) {
            setLocalSpec(pf.usageSpec);
            if (!status) onStatusUpdated(pf.statusSummary);
          }
        })
        .catch(() => {});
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
  const currentStatus: BreezeCloudAuthStatus = status?.status ?? 'unconfigured';
  const statusMeta = STATUS_META[currentStatus] ?? STATUS_META.unconfigured;
  const effectiveSpec = usageSpec ?? localSpec;
  const keyInfo = status?.apiKeyInfo;
  const balance = status?.balance;
  const entitlements = status?.entitlements;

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
      const res = await updateBreezeCloudConfig({
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        baseUrl: baseUrlInput,
        defaultModel,
        defaultVoiceId,
        verify: true,
      });
      if (res.preservedExistingKey) {
        setDrawerNotice('新 Key 校验失败，已保留原有 Key');
        return;
      }
      setApiKeyInput('');
      setBaseUrlInput(res.status.config.baseUrl || 'https://api.breeze.blue');
      setDefaultModel(res.status.config.defaultModel || 'breeze-tts-2');
      setDefaultVoiceId(res.status.config.defaultVoiceId || '');
      onStatusUpdated(res.status);
      if (res.verified) {
        setDrawerNotice('Breeze 云端配置已保存并通过在线校验');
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
      const st = await verifyBreezeCloudConfig({
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        ...(baseUrlInput.trim() ? { baseUrl: baseUrlInput.trim() } : {}),
      });
      onStatusUpdated(st);
      if (st.loggedIn) {
        setDrawerNotice('在线校验完成，余额与配额已刷新');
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
      const res = await deleteBreezeCloudConfig();
      setApiKeyInput('');
      setBaseUrlInput(res.status.config.baseUrl || 'https://api.breeze.blue');
      setDefaultModel(res.status.config.defaultModel || 'breeze-tts-2');
      setDefaultVoiceId(res.status.config.defaultVoiceId || '');
      onStatusUpdated(res.status);
      setDrawerNotice('已清除本地数据库中的 Breeze 云端凭证配置');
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
      data-testid="breeze-cloud-drawer-backdrop"
      data-drawer="breeze-cloud"
      role="dialog"
      aria-modal="true"
      aria-label="Breeze 云端语音账号与额度管理"
      onClick={onClose}
    >
      {isInitialLoading ? (
        <div
          className="agent-drawer heygen-drawer breeze-cloud-drawer"
          data-testid="breeze-cloud-drawer"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="heygen-drawer-accent-bar breeze-cloud-accent-bar" aria-hidden="true" />
          <div className="agent-drawer-head">
            <div className="agent-drawer-title">
              <span className="heygen-title-dot breeze-cloud-title-dot" aria-hidden="true" />
              <div>
                <h2>BreezeBlue 云端 API v1 · 登录态与配额中心</h2>
                <div className="muted">正在加载云端配置与积分余额...</div>
              </div>
            </div>
            <button
              type="button"
              className="btn-glass btn-sm"
              data-testid="breeze-cloud-drawer-close"
              onClick={onClose}
            >
              关闭
            </button>
          </div>
          <div className="agent-drawer-body">
            <div className="drawer-loading-state">正在连接 BreezeBlue 云端 API 并查询配额，请稍候...</div>
          </div>
        </div>
      ) : (
        <div
          className="agent-drawer heygen-drawer breeze-cloud-drawer"
          data-testid="breeze-cloud-drawer"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="heygen-drawer-accent-bar breeze-cloud-accent-bar" aria-hidden="true" />

          <div className="agent-drawer-head">
            <div className="agent-drawer-title">
              <span className="heygen-title-dot breeze-cloud-title-dot" aria-hidden="true" />
              <div>
                <h2>BreezeBlue 云端 API v1 · 登录态与配额中心</h2>
                <div className="muted">
                  xi-api-key 凭证配置 · 实时积分余额 · 音色槽位与并发配额
                </div>
              </div>
            </div>
            <button
              type="button"
              className="btn-glass btn-sm"
              data-testid="breeze-cloud-drawer-close"
              onClick={onClose}
            >
              关闭
            </button>
          </div>

          {shouldShowErrorBanner ? (
            <div
              className="agent-error-banner"
              data-testid="breeze-cloud-error-banner"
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
            {/* Live Status, Credits Balance, Key Budget & Entitlements */}
            <div className="agent-result-card">
              <div className="agent-result-head">
                <strong>当前登录态与积分钱包</strong>
                <span
                  className={statusMeta.pillClass}
                  data-testid="breeze-cloud-status-badge"
                  data-status={currentStatus}
                >
                  {statusMeta.label}
                </span>
              </div>

              <div
                className="heygen-balance-box"
                data-testid="breeze-cloud-balance-display"
                data-role="balance"
              >
                {balance && entitlements ? (
                  <>
                    <div className="heygen-account-identity">
                      <span className="muted">当前套餐</span>
                      <strong>{entitlements.planCode.toUpperCase()}</strong>
                      <span className="muted">
                        ({entitlements.status}
                        {entitlements.billingInterval ? ` · ${entitlements.billingInterval}` : ''}
                        {formatIsoDate(entitlements.currentPeriodEnd)
                          ? ` · 周期至 ${formatIsoDate(entitlements.currentPeriodEnd)}`
                          : ''}
                        )
                      </span>
                    </div>

                    <div className="heygen-balance-line">
                      <span>
                        共享钱包余额{' '}
                        <strong>{balance.balance.toLocaleString()} 积分</strong>
                        {balance.settlementPending ? (
                          <span className="muted">
                            {' '}
                            （含待落账消耗 · 每 {balance.settlementIntervalSeconds}s 结算）
                          </span>
                        ) : null}
                      </span>
                    </div>

                    <div className="breeze-cloud-quota-chips">
                      <span className="param-chip">
                        月度赠送: {entitlements.monthlyCreativeCredits.toLocaleString()} 积分
                      </span>
                      <span className="param-chip">
                        音色槽位上限: {entitlements.savedVoiceLimit} 个
                      </span>
                      <span className="param-chip">
                        最大并发: {entitlements.maxConcurrentGenerations}
                      </span>
                      <span className="param-chip">
                        商用授权: {entitlements.commercialUseAllowed ? '允许' : '仅非商用'}
                      </span>
                    </div>

                    {keyInfo ? (
                      <div className="heygen-key-sub muted" style={{ marginTop: 6 }}>
                        Key 名称: <strong>{keyInfo.name || keyInfo.id}</strong> ({keyInfo.prefix}) ·
                        状态: {keyInfo.status} · Key 预算:{' '}
                        {keyInfo.creditLimit !== null
                          ? `剩余 ${keyInfo.creditRemaining ?? 0} / 上限 ${keyInfo.creditLimit}（已用 ${keyInfo.creditUsed}）`
                          : `不限额度（已用 ${keyInfo.creditUsed}）`}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="muted">
                    {currentStatus === 'unconfigured'
                      ? '尚未配置 BreezeBlue 云端 API Key，请先在下方引导区获取并保存 brz_ 密钥。'
                      : '暂无账户积分与权益数据'}
                  </div>
                )}
              </div>

              <div className="heygen-key-meta">
                <div className="heygen-key-row">
                  <span className="muted">当前密钥：</span>
                  <code data-testid="breeze-cloud-masked-key">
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
                <div className="heygen-key-sub muted">
                  说明：Breeze 官方 API Key 接口不返回账号邮箱，仅返回当前 Key 名称、前缀、独立预算、账户积分钱包及套餐权益。
                </div>
              </div>
            </div>

            {/* Guided Login & Config */}
            <div className="agent-result-card">
              <div className="agent-result-head">
                <strong>引导登录与凭证配置</strong>
                <div className="row" style={{ gap: 10 }}>
                  <a
                    className="heygen-link"
                    data-testid="breeze-cloud-voice-library-link"
                    href={
                      effectiveSpec?.voiceLibraryUrl ||
                      'https://breezeblue.ai/zh/app/voice-library'
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    线上音色库 ↗
                  </a>
                  <a
                    className="heygen-link"
                    data-testid="breeze-cloud-onboarding-link"
                    href={
                      effectiveSpec?.apiKeySettingsUrl ||
                      'https://breezeblue.ai/zh/app/developer/api-keys'
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    获取 API Key ↗
                  </a>
                </div>
              </div>

              <ol className="heygen-guide-steps">
                <li>
                  打开 BreezeBlue 开发者控制台（<code>breezeblue.ai/zh/app/developer/api-keys</code>），新建并复制您的{' '}
                  <code>brz_...</code> API Key（创建后仅展示一次）。
                </li>
                <li>
                  Web Studio 与开发者 API 共享同一积分池；你也可以直接在{' '}
                  <code>breezeblue.ai/zh/app/voice-library</code> 浏览官方音色或在本工作台内置音色库直接搜索试听。
                </li>
                <li>
                  密钥仅保存在本地工作台 SQLite 数据库并掩码展示，绝不写入浏览器本地存储。
                </li>
              </ol>

              <div className="heygen-form-grid">
                <label className="param-cell heygen-form-span2">
                  <span>Breeze API Key (xi-api-key)</span>
                  <input
                    type="password"
                    name="breezeCloudApiKey"
                    autoComplete="off"
                    className="glass-input"
                    data-testid="breeze-cloud-apikey-input"
                    placeholder="粘贴 brz_... 密钥（留空则保留已保存密钥）"
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                  />
                </label>

                <label className="param-cell heygen-form-span2">
                  <span>API Base URL（默认官方 https://api.breeze.blue，可填本地 Mock 地址）</span>
                  <input
                    type="url"
                    name="breezeCloudBaseUrl"
                    className="glass-input"
                    data-testid="breeze-cloud-baseurl-input"
                    placeholder="https://api.breeze.blue"
                    value={baseUrlInput}
                    onChange={(e) => setBaseUrlInput(e.target.value)}
                  />
                </label>

                <label className="param-cell">
                  <span>默认云端模型</span>
                  <select
                    name="breezeCloudModel"
                    className="glass-select"
                    data-testid="breeze-cloud-model-select"
                    value={defaultModel}
                    onChange={(e) => setDefaultModel(e.target.value as BreezeCloudModelId)}
                  >
                    <option value="breeze-tts-2">Breeze TTS 2 (中英主力)</option>
                    <option value="breeze-tts-2-multilingual">
                      Breeze TTS 2 Multilingual (51 语种)
                    </option>
                  </select>
                </label>

                <label className="param-cell">
                  <span>默认云端音色 ID（可选）</span>
                  <input
                    type="text"
                    name="breezeCloudVoiceId"
                    className="glass-input"
                    data-testid="breeze-cloud-voiceid-input"
                    placeholder="如 voc_xxx（可在工作台音色库选定）"
                    value={defaultVoiceId}
                    onChange={(e) => setDefaultVoiceId(e.target.value)}
                  />
                </label>
              </div>

              <div className="agent-bench-bar">
                <button
                  type="button"
                  className="btn-glow btn-sm"
                  data-testid="breeze-cloud-save-verify-btn"
                  disabled={Boolean(submitting)}
                  onClick={handleSaveAndVerify}
                >
                  {submitting === 'save' ? '保存校验中...' : '保存并校验'}
                </button>
                <button
                  type="button"
                  className="btn-glass btn-sm"
                  data-testid="breeze-cloud-verify-btn"
                  disabled={Boolean(submitting)}
                  onClick={handleVerifyOnly}
                >
                  {submitting === 'verify' ? '校验中...' : '只校验'}
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  data-testid="breeze-cloud-clear-btn"
                  disabled={Boolean(submitting)}
                  onClick={handleClearConfig}
                >
                  {submitting === 'clear' ? '清除中...' : '清除配置'}
                </button>
              </div>
            </div>

            {/* Official Billing & API Spec */}
            <div
              className="agent-result-card"
              data-testid="breeze-cloud-usage-spec-card"
              data-role="usage-spec"
            >
              <div className="agent-result-head">
                <strong>BreezeBlue 官方计费与接口规范</strong>
                {effectiveSpec ? (
                  <div className="row" style={{ gap: 10 }}>
                    <a
                      className="heygen-link"
                      href={effectiveSpec.usageDashboardUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      用量账单 ↗
                    </a>
                    <a
                      className="heygen-link"
                      href={effectiveSpec.docsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      API {effectiveSpec.apiVersion} 文档 ↗
                    </a>
                  </div>
                ) : null}
              </div>

              {effectiveSpec ? (
                <>
                  <div className="heygen-spec-meta">
                    <span className="param-chip">API {effectiveSpec.apiVersion}</span>
                    <span className="param-chip">鉴权 {effectiveSpec.authHeader}</span>
                    <span className="param-chip">
                      单次上限 {effectiveSpec.maxCharsPerRequest} 字符（超长自动分片）
                    </span>
                  </div>
                  <div className="heygen-spec-notes">
                    <div>{effectiveSpec.billingRule}</div>
                    <div className="muted">{effectiveSpec.topupRule}</div>
                  </div>
                  <div className="heygen-spec-table">
                    {effectiveSpec.models.map((m) => (
                      <div key={m.modelId} className="heygen-spec-row">
                        <strong>{m.label}</strong>
                        <span className="muted">{m.description}</span>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="muted">正在加载 BreezeBlue API v1 规范...</div>
              )}
            </div>

            {onOpenLocalDeploy ? (
              <div className="agent-result-card">
                <div className="agent-result-head">
                  <strong>本机 GPU 离线部署（可选）</strong>
                  <button
                    type="button"
                    className="btn-glass btn-sm"
                    data-testid="breeze-drawer-deploy-local-btn"
                    onClick={() => {
                      onClose();
                      onOpenLocalDeploy();
                    }}
                  >
                    {localInstalled ? '检查 / 管理本地 Breeze' : '部署 Breeze 到本地'}
                  </button>
                </div>
                <div className="muted" style={{ fontSize: 12, lineHeight: 1.6 }}>
                  默认推荐使用云端模式（免独显、含商用授权）。若本机配备 12 GB 以上显存的 NVIDIA 显卡且用于非商用研究，可点击按钮查看性能要求并一键下载部署到本地。
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
};
