import React, { useCallback, useEffect, useState } from 'react';
import { useDrawerFocusTrap } from '../hooks/useDrawerFocusTrap.js';
import {
  type AgentBenchmarkResponse,
  type McpInfoResponse,
  clearMcpLogs,
  getMcpInfo,
  runAgentBenchmark,
} from '../api.js';

interface AgentMcpTriggerButtonProps {
  toolCount?: number;
  running?: boolean;
  onClick: () => void;
}

export const ApplePrismAgentButton: React.FC<AgentMcpTriggerButtonProps> = ({
  toolCount,
  running,
  onClick,
}) => (
  <button
    type="button"
    className={`apple-prism-btn${running ? ' is-running' : ''}`}
    onClick={onClick}
    title="查看 Agent MCP 实时运行日志与连接状态"
  >
    <span className="apple-prism-aura" aria-hidden="true" />
    <span className="apple-prism-core">
      <svg
        className="apple-prism-sparkle"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="applePrismGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#ff5e94" />
            <stop offset="35%" stopColor="#ffae42" />
            <stop offset="68%" stopColor="#38bdf8" />
            <stop offset="100%" stopColor="#a855f7" />
          </linearGradient>
        </defs>
        <path
          d="M12 2L14.65 8.85L21.5 11.5L14.65 14.15L12 21L9.35 14.15L2.5 11.5L9.35 8.85L12 2Z"
          fill="url(#applePrismGrad)"
        />
        <path
          d="M19 3L19.8 5.2L22 6L19.8 6.8L19 9L18.2 6.8L16 6L18.2 5.2L19 3Z"
          fill="#ffffff"
          fillOpacity="0.9"
        />
      </svg>
      <span className="apple-prism-label">{running ? 'MCP 执行中' : 'Agent MCP'}</span>
      {typeof toolCount === 'number' && toolCount > 0 ? (
        <span className="apple-prism-badge">{toolCount}</span>
      ) : null}
    </span>
  </button>
);

interface AgentMcpDrawerProps {
  open: boolean;
  projectId: string;
  onClose: () => void;
  onActiveChange?: (active: boolean) => void;
  onSyncAssets?: () => void;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

export const AgentMcpDrawer: React.FC<AgentMcpDrawerProps> = ({
  open,
  projectId,
  onClose,
  onActiveChange,
  onSyncAssets,
}) => {
  const [tab, setTab] = useState<'logs' | 'mcp'>('logs');
  const [clientTab, setClientTab] = useState<'codex' | 'antigravity'>('codex');
  const [mcpInfo, setMcpInfo] = useState<McpInfoResponse | null>(null);
  const [benchmark, setBenchmark] = useState<AgentBenchmarkResponse | null>(null);
  const [benchRunning, setBenchRunning] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string>('');

  const refreshMcpInfo = useCallback(async () => {
    try {
      const info = await getMcpInfo();
      setMcpInfo(info);
      setError(null);
      setLastUpdated(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
      onActiveChange?.((info.stats.activeCalls?.length ?? 0) > 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [onActiveChange]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    refreshMcpInfo();
    const timer = window.setInterval(() => {
      refreshMcpInfo();
    }, 1500);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
      window.clearInterval(timer);
    };
  }, [open, onClose, refreshMcpInfo]);

  const drawerRef = useDrawerFocusTrap(open);
  if (!open) return null;

  const activeCalls = mcpInfo?.stats.activeCalls ?? [];
  const recentCalls = mcpInfo?.stats.recentCalls ?? [];

  const handleBenchmark = async () => {
    if (benchRunning) return;
    setError(null);
    setBenchRunning(true);
    try {
      const res = await runAgentBenchmark(projectId);
      setBenchmark(res);
      setMcpInfo((prev) => (prev ? { ...prev, stats: res.stats } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBenchRunning(false);
    }
  };

  const handleClearLogs = async () => {
    try {
      const res = await clearMcpLogs();
      setMcpInfo((prev) => (prev ? { ...prev, stats: res.stats } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const endpointUrl = mcpInfo?.endpointUrl || 'http://127.0.0.1:3001/mcp';
  const codexToml =
    mcpInfo?.codexConfigSnippet ||
    `[mcp_servers.digital-human-workbench]\nurl = "${endpointUrl}"`;
  const codexCli =
    mcpInfo?.codexCliCommand ||
    `codex mcp add digital-human-workbench --url ${endpointUrl}`;
  const codexStdioToml = mcpInfo?.codexStdioConfigSnippet || '';
  const antigravityJson = JSON.stringify(
    mcpInfo?.clientConfigSnippet || {
      mcpServers: {
        'digital-human-workbench': {
          url: endpointUrl,
        },
      },
    },
    null,
    2,
  );

  return (
    <div
      ref={drawerRef}
      tabIndex={-1}
      className="agent-drawer-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Agent MCP 运行日志与状态监视器"
    >
      <div className="agent-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="agent-drawer-prism-bar" aria-hidden="true" />

        <div className="agent-drawer-head">
          <div className="agent-drawer-title">
            <span className="agent-title-dot" />
            <div>
              <h2>Agent MCP · 运行日志与状态监视器</h2>
              <div className="muted">
                兼容 OpenAI Codex / 反重力 (Antigravity) / Streamable HTTP · 实时监控{' '}
                {endpointUrl}
              </div>
            </div>
          </div>
          <button type="button" className="btn-glass btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="agent-drawer-tabs">
          <button
            type="button"
            className={`agent-tab-btn${tab === 'logs' ? ' active' : ''}`}
            onClick={() => setTab('logs')}
          >
            实时运行日志 {recentCalls.length > 0 ? `(${recentCalls.length})` : ''}
          </button>
          <button
            type="button"
            className={`agent-tab-btn${tab === 'mcp' ? ' active' : ''}`}
            onClick={() => setTab('mcp')}
          >
            MCP 接入配置 & 连通性自检
          </button>
        </div>

        {error ? <div className="agent-error-banner">{error}</div> : null}

        {tab === 'logs' ? (
          <div className="agent-drawer-body">
            <div className="agent-kpi-grid">
              <div className="agent-kpi">
                <span className="muted">当前执行中</span>
                <strong>{activeCalls.length > 0 ? `${activeCalls.length} 个任务` : '空闲待命'}</strong>
              </div>
              <div className="agent-kpi">
                <span className="muted">累计调用</span>
                <strong>{mcpInfo?.stats.totalCalls ?? 0}</strong>
              </div>
              <div className="agent-kpi">
                <span className="muted">成功率</span>
                <strong>{mcpInfo?.stats.successRate ?? 100}%</strong>
              </div>
              <div className="agent-kpi">
                <span className="muted">平均 / P95 延迟</span>
                <strong>
                  {mcpInfo?.stats.avgLatencyMs ?? 0} / {mcpInfo?.stats.p95LatencyMs ?? 0} ms
                </strong>
              </div>
            </div>

            <div className="agent-bench-bar">
              <button type="button" className="btn-glass btn-sm" onClick={refreshMcpInfo}>
                刷新日志 {lastUpdated ? `(${lastUpdated})` : ''}
              </button>
              {onSyncAssets ? (
                <button type="button" className="btn-glass btn-sm" onClick={onSyncAssets}>
                  刷新工作台素材库
                </button>
              ) : null}
              <button
                type="button"
                className="btn-glass btn-sm"
                disabled={recentCalls.length === 0}
                onClick={handleClearLogs}
              >
                清空日志
              </button>
            </div>

            {activeCalls.length > 0 ? (
              <div className="agent-result-card">
                <div className="agent-result-head">
                  <span className="agent-status-pill ok">正在执行中</span>
                  <span className="muted">外部 Agent 正在调用本地工作台工具</span>
                </div>
                <div className="agent-steps-list">
                  {activeCalls.map((c) => (
                    <div key={c.id} className="agent-step-item">
                      <div className="agent-step-top">
                        <code className="agent-step-tool">{c.tool}</code>
                        <span className="agent-step-badge ok">
                          RUNNING · {(c.elapsedMs / 1000).toFixed(1)}s
                        </span>
                      </div>
                      <div className="agent-step-summary">参数：{c.argsSummary}</div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="agent-result-card">
              <div className="agent-result-head">
                <strong>MCP 工具调用日志（自动每 1.5s 刷新）</strong>
                <span className="muted">仅展示运行记录 · 任务请由 Codex 或反重力对话框下发</span>
              </div>

              {recentCalls.length === 0 ? (
                <div className="muted" style={{ padding: '14px 2px', lineHeight: 1.6 }}>
                  暂无调用记录。直接在 Codex 或反重力对话框下达数字人配音、剪辑草稿或渲染指令，此处会实时显示每一步 MCP 工具调用的状态、参数与耗时。
                </div>
              ) : (
                <div className="agent-steps-list">
                  {recentCalls.map((c) => (
                    <div key={c.id} className="agent-step-item">
                      <div className="agent-step-top">
                        <span className="muted" style={{ fontSize: 11 }}>
                          {formatTime(c.timestamp)}
                        </span>
                        <code className="agent-step-tool">{c.tool}</code>
                        <span className={`agent-step-badge ${c.ok ? 'ok' : 'err'}`}>
                          {c.ok ? 'OK' : 'ERR'} · {c.durationMs}ms
                        </span>
                      </div>
                      {c.argsSummary ? (
                        <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }}>
                          入参：{c.argsSummary}
                        </div>
                      ) : null}
                      <div className="agent-step-summary">
                        {c.ok ? c.resultSummary || '执行成功' : `失败：${c.error || '未知错误'}`}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="agent-drawer-body">
            <div className="agent-bench-bar">
              <button
                type="button"
                className="btn-glass btn-sm"
                disabled={benchRunning}
                onClick={handleBenchmark}
              >
                {benchRunning ? '正在自检...' : '运行 MCP 连通性自检'}
              </button>
              <button
                type="button"
                className="btn-glass btn-sm"
                onClick={() => handleCopyText('codex-cli', codexCli)}
              >
                {copiedKey === 'codex-cli' ? '已复制 Codex 一键接入命令' : '复制 Codex CLI 接入命令'}
              </button>
              <button
                type="button"
                className="btn-glass btn-sm"
                onClick={() =>
                  handleCopyText(
                    clientTab === 'codex' ? 'codex-toml' : 'agy-json',
                    clientTab === 'codex' ? codexToml : antigravityJson,
                  )
                }
              >
                {copiedKey === 'codex-toml'
                  ? '已复制 Codex TOML'
                  : copiedKey === 'agy-json'
                    ? '已复制 Antigravity JSON'
                    : clientTab === 'codex'
                      ? '复制 Codex TOML 配置'
                      : '复制 Antigravity JSON'}
              </button>
            </div>

            {benchmark ? (
              <div className="agent-result-card">
                <div className="agent-result-head">
                  <span className={`agent-status-pill ${benchmark.ok ? 'ok' : 'err'}`}>
                    {benchmark.ok ? '自检通过' : '自检异常'}
                  </span>
                  <span className="muted">3 项核心工具总耗时 {benchmark.totalMs} ms</span>
                </div>
                <div className="agent-steps-list">
                  {benchmark.checks.map((c) => (
                    <div key={c.name} className="agent-step-item">
                      <div className="agent-step-top">
                        <span>{c.name}</span>
                        <span className={`agent-step-badge ${c.ok ? 'ok' : 'err'}`}>
                          {c.ok ? 'PASS' : 'FAIL'} · {c.durationMs}ms
                        </span>
                      </div>
                      <div className="agent-step-summary">{c.detail}</div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="agent-code-block">
              <div className="agent-bench-bar" style={{ marginBottom: 10 }}>
                <button
                  type="button"
                  className={`agent-tab-btn${clientTab === 'codex' ? ' active' : ''}`}
                  data-testid="mcp-client-tab-codex"
                  onClick={() => setClientTab('codex')}
                >
                  OpenAI Codex (推荐)
                </button>
                <button
                  type="button"
                  className={`agent-tab-btn${clientTab === 'antigravity' ? ' active' : ''}`}
                  data-testid="mcp-client-tab-antigravity"
                  onClick={() => setClientTab('antigravity')}
                >
                  反重力 (Antigravity) / Cursor
                </button>
              </div>

              {clientTab === 'codex' ? (
                <>
                  <div className="muted" style={{ marginBottom: 6 }}>
                    方式一（推荐）终端一键注册到 Codex：
                  </div>
                  <pre>{codexCli}</pre>
                  <div className="muted" style={{ margin: '10px 0 6px' }}>
                    方式二：手动写入 <code>~/.codex/config.toml</code>（Streamable HTTP，兼容 Codex CLI / Desktop）：
                  </div>
                  <pre>{codexToml}</pre>
                  {codexStdioToml ? (
                    <>
                      <div
                        className="row"
                        style={{
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          margin: '10px 0 6px',
                        }}
                      >
                        <span className="muted">
                          方式三（备选 Stdio 桥接，适合受限沙箱或旧版客户端）：
                        </span>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => handleCopyText('codex-stdio', codexStdioToml)}
                        >
                          {copiedKey === 'codex-stdio' ? '已复制 Stdio TOML' : '复制 Stdio 配置'}
                        </button>
                      </div>
                      <pre>{codexStdioToml}</pre>
                    </>
                  ) : null}
                  <div className="muted" style={{ marginTop: 8, lineHeight: 1.55 }}>
                    接入步骤：① 保持工作台运行（3001 端口）→ ② 在终端执行上方 <code>codex mcp add</code> 命令或写入{' '}
                    <code>~/.codex/config.toml</code> → ③ 重启 Codex 会话即可调用全部 {mcpInfo?.tools.length ?? 13} 个工作台工具。
                  </div>
                </>
              ) : (
                <>
                  <div className="muted" style={{ marginBottom: 6 }}>
                    反重力 (Antigravity) 全局配置 <code>~/.gemini/config/mcp_config.json</code>：
                  </div>
                  <pre>{antigravityJson}</pre>
                  <div className="muted" style={{ marginTop: 8, lineHeight: 1.55 }}>
                    接入步骤：① 保持工作台运行（3001 端口）→ ② 在反重力点击右上角{' '}
                    <strong>… &gt; MCP Servers</strong> 刷新 → ③ 直接对反重力下达配音/草稿/渲染指令。
                  </div>
                </>
              )}
            </div>

            <div className="agent-tools-list">
              {(mcpInfo?.tools || []).map((t) => (
                <div key={t.name} className="agent-tool-row">
                  <code>{t.name}</code>
                  <span>{t.description}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
