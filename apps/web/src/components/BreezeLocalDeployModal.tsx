import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDrawerFocusTrap } from '../hooks/useDrawerFocusTrap.js';
import {
  type BreezeDeployMirror,
  type BreezeDeployPreflight,
  type BreezeDeployState,
  cancelBreezeLocalDeploy,
  formatApiError,
  getBreezeDeployPreflight,
  getBreezeDeployStatus,
  rescanBreezeLocal,
  setBreezeLocalPaths,
  startBreezeLocalDeploy,
} from '../api.js';

export interface BreezeLocalDeployModalProps {
  open: boolean;
  onClose: () => void;
  onUseCloud: () => void;
  onDeployCompleted?: () => void;
  onSwitchToLocalAndWarmup?: () => void;
}

const STEP_BADGE_TEXT: Record<string, string> = {
  pending: '等待',
  running: '执行中',
  done: '完成',
  skipped: '已就绪',
  error: '失败',
};

const CHECK_BADGE_TEXT: Record<'pass' | 'warn' | 'fail', string> = {
  pass: '达标',
  warn: '注意',
  fail: '不满足',
};

export const BreezeLocalDeployModal: React.FC<BreezeLocalDeployModalProps> = ({
  open,
  onClose,
  onUseCloud,
  onDeployCompleted,
  onSwitchToLocalAndWarmup,
}) => {
  const [preflight, setPreflight] = useState<BreezeDeployPreflight | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [deployState, setDeployState] = useState<BreezeDeployState | null>(null);
  const [mirror, setMirror] = useState<BreezeDeployMirror>('auto');
  const [ackConfirmed, setAckConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customModelDir, setCustomModelDir] = useState('');
  const [rescanning, setRescanning] = useState(false);
  const [pathNotice, setPathNotice] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'confirm' | 'progress'>('confirm');
  const logBoxRef = useRef<HTMLPreElement | null>(null);
  const prevStatusRef = useRef<string | null>(null);

  const loadPreflightAndStatus = useCallback(async () => {
    setPreflightLoading(true);
    setError(null);
    try {
      const [pf, st] = await Promise.all([
        getBreezeDeployPreflight(),
        getBreezeDeployStatus(),
      ]);
      setPreflight(pf);
      setDeployState(st);
      if (st.status === 'running') {
        setViewMode('progress');
      }
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setPreflightLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setAckConfirmed(false);
    setViewMode('confirm');
    void loadPreflightAndStatus();
  }, [open, loadPreflightAndStatus]);

  useEffect(() => {
    if (!open || deployState?.status !== 'running') return;
    const timer = window.setInterval(() => {
      getBreezeDeployStatus()
        .then((st) => {
          setDeployState(st);
          if (st.status === 'completed' && prevStatusRef.current !== 'completed') {
            onDeployCompleted?.();
            void getBreezeDeployPreflight().then(setPreflight).catch(() => {});
          }
          prevStatusRef.current = st.status;
        })
        .catch(() => {});
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, deployState?.status, onDeployCompleted]);

  useEffect(() => {
    prevStatusRef.current = deployState?.status ?? null;
  }, [deployState?.status]);

  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [deployState?.logs.length]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const dialogRef = useDrawerFocusTrap(open);

  if (!open) return null;

  const isRunning = deployState?.status === 'running';
  const showProgress = viewMode === 'progress' || isRunning;
  const alreadyInstalled = Boolean(preflight?.existing.installed);

  const handleStartDeploy = async () => {
    if (submitting || isRunning) return;
    setSubmitting(true);
    setError(null);
    try {
      const next = await startBreezeLocalDeploy({ mirror });
      setDeployState(next);
      setViewMode('progress');
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelDeploy = async () => {
    try {
      const next = await cancelBreezeLocalDeploy();
      setDeployState(next);
    } catch (err) {
      setError(formatApiError(err));
    }
  };

  const handleRescanLocal = async () => {
    setRescanning(true);
    setError(null);
    setPathNotice(null);
    try {
      const st = await rescanBreezeLocal();
      await loadPreflightAndStatus();
      onDeployCompleted?.();
      setPathNotice(
        st.modelDownloaded
          ? `已自动识别到本地 Breeze 模型权重：${st.modelDir || ''}`
          : '未在常见目录或 HuggingFace 缓存中发现完整模型权重，可手动填写已有权重目录。',
      );
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setRescanning(false);
    }
  };

  const handleApplyCustomModelDir = async () => {
    const trimmed = customModelDir.trim();
    if (!trimmed) return;
    setRescanning(true);
    setError(null);
    setPathNotice(null);
    try {
      const st = await setBreezeLocalPaths({ breezeModelDir: trimmed });
      setCustomModelDir('');
      await loadPreflightAndStatus();
      onDeployCompleted?.();
      setPathNotice(`已绑定本地模型目录：${st.modelDir || trimmed}`);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setRescanning(false);
    }
  };

  return (
    <div
      className="kaikou-modal-backdrop breeze-deploy-backdrop"
      data-testid="breeze-local-deploy-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Breeze TTS 2 本地部署与性能要求确认"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="kaikou-modal breeze-deploy-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="kaikou-modal-head">
          <div>
            <strong>
              {showProgress
                ? '正在部署 Breeze TTS 2 到本机 GPU'
                : '部署 Breeze TTS 2 到本地 · 性能要求确认'}
            </strong>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              工作台默认使用 Breeze 云端（免独显、开箱即用）；本地部署需满足以下 GPU 与磁盘要求
            </div>
          </div>
          <button
            type="button"
            className="btn-glass btn-sm"
            data-testid="breeze-deploy-close"
            onClick={onClose}
          >
            {isRunning ? '后台运行' : '关闭'}
          </button>
        </div>

        <div className="kaikou-modal-body">
          {error ? (
            <div className="agent-error-banner" role="alert">
              {error}
            </div>
          ) : null}

          {!showProgress ? (
            <>
              {/* Official Performance Requirements Callout */}
              <div
                className="breeze-deploy-req-card"
                data-testid="breeze-performance-requirements"
              >
                <div className="breeze-deploy-req-head">
                  <strong>⚠ 下载前请确认 Breeze TTS 2 本地性能要求</strong>
                  <span className="breeze-deploy-badge warn">高算力模型</span>
                </div>
                <div className="breeze-deploy-req-grid">
                  <div className="breeze-deploy-req-item">
                    <span className="muted">独立显卡 (GPU)</span>
                    <strong>NVIDIA CUDA 显卡</strong>
                    <span className="muted">建议 RTX 3060 12G / 4060 Ti 16G / 4070+（不支持无独显实时推理）</span>
                  </div>
                  <div className="breeze-deploy-req-item">
                    <span className="muted">显存要求 (VRAM)</span>
                    <strong>最低建议 12 GB</strong>
                    <span className="muted">Eager 推理实占 ~7.7 GiB；Fast Path 加速需 24 GB 显存</span>
                  </div>
                  <div className="breeze-deploy-req-item">
                    <span className="muted">系统内存 & 磁盘</span>
                    <strong>≥ 16 GB RAM · ≥ 20 GB 磁盘</strong>
                    <span className="muted">首次下载约 10–12 GB（权重 ~7.2 GB + CUDA PyTorch 环境）</span>
                  </div>
                  <div className="breeze-deploy-req-item">
                    <span className="muted">运行环境 & 许可</span>
                    <strong>Python 3.10–3.12 · 仅非商用</strong>
                    <span className="muted">自动创建独立 venv；商用请直接使用默认的 Breeze 云端 API</span>
                  </div>
                </div>
              </div>

              {/* Live Hardware Self-Check */}
              <div className="breeze-deploy-section">
                <div className="breeze-deploy-section-head">
                  <strong>本机硬件与环境实时体检</strong>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={preflightLoading}
                    onClick={() => void loadPreflightAndStatus()}
                  >
                    {preflightLoading ? '检测中...' : '重新检测'}
                  </button>
                </div>

                {preflightLoading && !preflight ? (
                  <div className="muted" style={{ padding: '12px 0' }}>
                    正在检测本机显卡、显存、磁盘空间、Python 环境与下载源连通性...
                  </div>
                ) : preflight ? (
                  <>
                    <div className="breeze-deploy-checks">
                      {preflight.checks.map((item) => (
                        <div key={item.key} className={`breeze-check-row is-${item.status}`}>
                          <div className="breeze-check-main">
                            <div className="breeze-check-title">
                              <strong>{item.label}</strong>
                              <span className={`breeze-deploy-badge ${item.status}`}>
                                {CHECK_BADGE_TEXT[item.status]}
                              </span>
                            </div>
                            <div className="breeze-check-values">
                              <span>要求：{item.required}</span>
                              <span>本机：{item.actual}</span>
                            </div>
                            <div className="muted" style={{ fontSize: 11.5 }}>
                              {item.detail}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>

                    {preflight.blockers.length > 0 ? (
                      <div className="agent-error-banner" role="alert">
                        <strong>当前环境暂不满足部署条件：</strong>
                        {preflight.blockers.join('；')}
                      </div>
                    ) : null}

                    {preflight.warnings.length > 0 ? (
                      <div className="breeze-deploy-warn-banner">
                        <strong>性能提醒：</strong>
                        {preflight.warnings.join(' ')}
                      </div>
                    ) : null}

                    {alreadyInstalled ? (
                      <div className="heygen-notice-banner">
                        检测到本机已完成 Breeze TTS 2 部署（{preflight.paths.breezeModelDir}）。如需补全或同步最新本地服务脚本，仍可点击下方按钮执行无损校验与更新。
                      </div>
                    ) : null}

                    {/* Download Source & Target Path */}
                    <div className="breeze-deploy-mirror-box">
                      <div className="breeze-deploy-section-head">
                        <strong>下载通道与断点续传源</strong>
                        <div className="breeze-net-pills">
                          <span
                            className={`breeze-net-pill ${preflight.network.githubReachable ? 'ok' : 'warn'}`}
                          >
                            GitHub {preflight.network.githubReachable ? '通畅' : '受限'}
                          </span>
                          <span
                            className={`breeze-net-pill ${preflight.network.hfMirrorReachable ? 'ok' : 'warn'}`}
                          >
                            国内镜像 {preflight.network.hfMirrorReachable ? '通畅' : '待重试'}
                          </span>
                          <span
                            className={`breeze-net-pill ${preflight.network.hfOfficialReachable ? 'ok' : 'warn'}`}
                          >
                            HF 官方 {preflight.network.hfOfficialReachable ? '通畅' : '受限'}
                          </span>
                        </div>
                      </div>

                      <div className="breeze-mirror-options" role="radiogroup" aria-label="选择下载源">
                        {(
                          [
                            [
                              'auto',
                              `自动择优（推荐 · 当前优先 ${
                                preflight.network.recommendedMirror === 'hf-mirror'
                                  ? '国内镜像'
                                  : 'HF 官方'
                              }，失败自动回退）`,
                            ],
                            ['hf-mirror', '国内高速镜像（hf-mirror.com + 清华 PyPI）'],
                            ['official', 'Hugging Face 官方直连（huggingface.co）'],
                          ] as const
                        ).map(([val, label]) => (
                          <label
                            key={val}
                            className={`breeze-mirror-option ${mirror === val ? 'active' : ''}`}
                          >
                            <input
                              type="radio"
                              name="breezeDeployMirror"
                              value={val}
                              checked={mirror === val}
                              onChange={() => setMirror(val)}
                            />
                            <span>{label}</span>
                          </label>
                        ))}
                      </div>

                      <div className="breeze-deploy-paths muted">
                        <span>安装根目录：<code>{preflight.paths.runtimeRoot}</code></span>
                        <span>权重目录：<code>{preflight.paths.breezeModelDir}</code></span>
                        <span>全程支持断点续传与幂等跳过，中断后重新点击可接着下载。</span>
                      </div>

                      <div className="breeze-custom-path-row" style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                        <input
                          type="text"
                          className="glass-input"
                          style={{ flex: 1, minWidth: 220, fontSize: 12 }}
                          placeholder="已有 Breeze-TTS-2 模型目录？粘贴本地绝对路径（如 E:\DigitalHumanRuntime\models\Breeze-TTS-2）..."
                          value={customModelDir}
                          onChange={(e) => setCustomModelDir(e.target.value)}
                          disabled={rescanning}
                        />
                        <button
                          type="button"
                          className="btn-glass btn-xs"
                          disabled={rescanning || !customModelDir.trim()}
                          onClick={() => void handleApplyCustomModelDir()}
                        >
                          绑定模型目录
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          disabled={rescanning}
                          onClick={() => void handleRescanLocal()}
                        >
                          {rescanning ? '扫描中...' : '重新扫描本机模型'}
                        </button>
                      </div>
                      {pathNotice ? (
                        <div className="muted" style={{ fontSize: 12, marginTop: 6, color: '#7dd3fc' }}>
                          {pathNotice}
                        </div>
                      ) : null}
                    </div>

                    <label className="breeze-deploy-ack">
                      <input
                        type="checkbox"
                        data-testid="breeze-deploy-ack-checkbox"
                        checked={ackConfirmed}
                        onChange={(e) => setAckConfirmed(e.target.checked)}
                      />
                      <span>
                        我已知晓 Breeze TTS 2 本地部署需要 <strong>12 GB+ NVIDIA 显存</strong>、约{' '}
                        <strong>20 GB 磁盘空间</strong>，且开源权重仅限研究与非商用用途，确认开始下载。
                      </span>
                    </label>
                  </>
                ) : null}
              </div>
            </>
          ) : (
            /* Live Deployment Progress */
            <div className="breeze-deploy-progress-wrap" data-testid="breeze-deploy-progress">
              <div className="breeze-deploy-progress-head">
                <div>
                  <strong>{deployState?.detail || '正在准备本地部署...'}</strong>
                  <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                    {deployState?.resolvedHfEndpoint
                      ? `当前模型下载源：${deployState.resolvedHfEndpoint}`
                      : '正在探测最快下载通道...'}
                  </div>
                </div>
                <strong className="breeze-deploy-pct">{deployState?.progress ?? 0}%</strong>
              </div>

              <div className="breeze-deploy-bar-track">
                <div
                  className={`breeze-deploy-bar-fill is-${deployState?.status || 'running'}`}
                  style={{ width: `${deployState?.progress ?? 0}%` }}
                />
              </div>

              <div className="breeze-deploy-steps">
                {(deployState?.steps ?? []).map((step, idx) => (
                  <div key={step.key} className={`breeze-deploy-step is-${step.status}`}>
                    <span className="breeze-deploy-step-idx">{idx + 1}</span>
                    <div className="breeze-deploy-step-body">
                      <div className="breeze-deploy-step-top">
                        <strong>{step.label}</strong>
                        <span className={`breeze-deploy-badge ${step.status}`}>
                          {STEP_BADGE_TEXT[step.status] || step.status}
                        </span>
                      </div>
                      <div className="muted" style={{ fontSize: 11.5 }}>
                        {step.detail}
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="breeze-deploy-log-wrap">
                <div className="breeze-deploy-section-head">
                  <strong>实时下载与安装日志</strong>
                  <span className="muted" style={{ fontSize: 11.5 }}>
                    共 {deployState?.logs.length ?? 0} 行
                  </span>
                </div>
                <pre ref={logBoxRef} className="breeze-deploy-log">
                  {deployState?.logs.length
                    ? deployState.logs.join('\n')
                    : '等待输出日志...'}
                </pre>
              </div>
            </div>
          )}
        </div>

        <div className="kaikou-modal-footer breeze-deploy-footer">
          {!showProgress ? (
            <>
              <button
                type="button"
                className="btn-glass"
                onClick={() => {
                  onUseCloud();
                  onClose();
                }}
              >
                继续使用 Breeze 云端（推荐）
              </button>
              <button
                type="button"
                className="btn-glow"
                data-testid="breeze-deploy-confirm-btn"
                disabled={
                  submitting ||
                  preflightLoading ||
                  !preflight?.canDeploy ||
                  !ackConfirmed
                }
                onClick={handleStartDeploy}
              >
                {submitting
                  ? '正在启动部署...'
                  : alreadyInstalled
                    ? '校验并更新本地 Breeze 部署'
                    : '确认满足要求，开始下载部署'}
              </button>
            </>
          ) : isRunning ? (
            <>
              <button type="button" className="btn-ghost" onClick={handleCancelDeploy}>
                取消部署（下次可续传）
              </button>
              <button type="button" className="btn-glass" onClick={onClose}>
                最小化到后台运行
              </button>
            </>
          ) : deployState?.status === 'completed' ? (
            <>
              <button type="button" className="btn-glass" onClick={onClose}>
                完成并关闭
              </button>
              <button
                type="button"
                className="btn-glow"
                onClick={() => {
                  onSwitchToLocalAndWarmup?.();
                  onClose();
                }}
              >
                切换到本机 GPU 并预热模型
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn-glass"
                onClick={() => {
                  onUseCloud();
                  onClose();
                }}
              >
                切回 Breeze 云端
              </button>
              <button
                type="button"
                className="btn-glow"
                onClick={() => {
                  setViewMode('confirm');
                  void loadPreflightAndStatus();
                }}
              >
                返回检测并断点续传
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
