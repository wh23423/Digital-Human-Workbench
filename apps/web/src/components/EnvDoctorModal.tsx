import React, { useCallback, useEffect, useState } from 'react';
import { useDrawerFocusTrap } from '../hooks/useDrawerFocusTrap.js';
import {
  type EnvDoctorReport,
  type EnvRepairAction,
  formatApiError,
  getEnvDoctorCheck,
  runEnvDoctorRepair,
} from '../api.js';

export interface EnvDoctorModalProps {
  open: boolean;
  initialReport?: EnvDoctorReport | null;
  onClose: () => void;
  onReportUpdated?: (report: EnvDoctorReport) => void;
}

const STATUS_LABEL: Record<'pass' | 'warn' | 'fail', string> = {
  pass: '正常',
  warn: '建议完善',
  fail: '异常',
};

const STATUS_COLOR: Record<'pass' | 'warn' | 'fail', string> = {
  pass: '#10b981',
  warn: '#f59e0b',
  fail: '#ef4444',
};

export const EnvDoctorModal: React.FC<EnvDoctorModalProps> = ({
  open,
  initialReport,
  onClose,
  onReportUpdated,
}) => {
  const [report, setReport] = useState<EnvDoctorReport | null>(initialReport ?? null);
  const [loading, setLoading] = useState(false);
  const [repairingAction, setRepairingAction] = useState<EnvRepairAction | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useDrawerFocusTrap(open);

  const loadCheck = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getEnvDoctorCheck();
      setReport(res);
      onReportUpdated?.(res);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setLoading(false);
    }
  }, [onReportUpdated]);

  useEffect(() => {
    if (!open) return;
    void loadCheck();
  }, [open, loadCheck]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !repairingAction) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, repairingAction, onClose]);

  const handleRepair = async (action: EnvRepairAction) => {
    setRepairingAction(action);
    setError(null);
    setLogs((prev) => [...prev, `>>> 开始执行环境修复：${action} ...`]);
    try {
      const res = await runEnvDoctorRepair(action);
      setReport(res.report);
      onReportUpdated?.(res.report);
      setLogs((prev) => [...prev, ...res.logs, res.ok ? '>>> 修复完成！' : '>>> 修复结束，仍有项目需人工确认。']);
    } catch (err) {
      const msg = formatApiError(err);
      setError(msg);
      setLogs((prev) => [...prev, `[error] ${msg}`]);
    } finally {
      setRepairingAction(null);
    }
  };

  if (!open) return null;

  const hasRepairable = Boolean(report?.items.some((i) => i.repairable));

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="运行环境体检与一键安装修复"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(2, 6, 18, 0.72)',
        backdropFilter: 'blur(8px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '20px',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !repairingAction) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        style={{
          width: 'min(760px, 96vw)',
          maxHeight: '88vh',
          display: 'flex',
          flexDirection: 'column',
          background: 'linear-gradient(180deg, rgba(14, 24, 44, 0.98), rgba(8, 14, 28, 0.98))',
          border: '1px solid rgba(56, 189, 248, 0.28)',
          borderRadius: '16px',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.6)',
          color: '#e2e8f0',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '16px 20px',
            borderBottom: '1px solid rgba(148, 163, 184, 0.16)',
          }}
        >
          <div>
            <div style={{ fontSize: '16px', fontWeight: 700, color: '#f8fafc' }}>
              运行环境体检与一键安装修复
            </div>
            <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '2px' }}>
              {report
                ? `v${report.appVersion} · ${report.platform} · 通过 ${report.passCount} / 注意 ${report.warnCount} / 异常 ${report.failCount}`
                : '正在检测本机运行时、音视频引擎、目录权限与安全配置...'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button
              type="button"
              className="btn-glass btn-sm"
              disabled={loading || Boolean(repairingAction)}
              onClick={() => void loadCheck()}
            >
              {loading ? '检测中...' : '重新体检'}
            </button>
            <button
              type="button"
              className="btn-glass btn-sm"
              disabled={Boolean(repairingAction)}
              onClick={onClose}
            >
              关闭
            </button>
          </div>
        </div>

        <div style={{ padding: '16px 20px', overflowY: 'auto', flex: 1 }}>
          {error ? (
            <div
              style={{
                padding: '10px 12px',
                marginBottom: '12px',
                borderRadius: '8px',
                background: 'rgba(239, 68, 68, 0.14)',
                border: '1px solid rgba(239, 68, 68, 0.35)',
                color: '#fca5a5',
                fontSize: '13px',
              }}
            >
              {error}
            </div>
          ) : null}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {(report?.items ?? []).map((item) => (
              <div
                key={item.key}
                style={{
                  padding: '12px 14px',
                  borderRadius: '10px',
                  background: 'rgba(15, 23, 42, 0.7)',
                  border: `1px solid ${
                    item.status === 'fail'
                      ? 'rgba(239, 68, 68, 0.45)'
                      : item.status === 'warn'
                        ? 'rgba(245, 158, 11, 0.35)'
                        : 'rgba(56, 189, 248, 0.16)'
                  }`,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '12px',
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span
                      style={{
                        width: '8px',
                        height: '8px',
                        borderRadius: '999px',
                        background: STATUS_COLOR[item.status],
                        flexShrink: 0,
                      }}
                    />
                    <span style={{ fontWeight: 600, fontSize: '14px', color: '#f1f5f9' }}>
                      {item.label}
                    </span>
                    <span
                      style={{
                        fontSize: '11px',
                        padding: '1px 7px',
                        borderRadius: '999px',
                        background: `${STATUS_COLOR[item.status]}22`,
                        color: STATUS_COLOR[item.status],
                        border: `1px solid ${STATUS_COLOR[item.status]}55`,
                      }}
                    >
                      {STATUS_LABEL[item.status]}
                    </span>
                  </div>
                  <div style={{ fontSize: '12px', color: '#cbd5e1', marginTop: '4px' }}>
                    当前：{item.current} · 要求：{item.required}
                  </div>
                  <div
                    style={{
                      fontSize: '11.5px',
                      color: '#94a3b8',
                      marginTop: '3px',
                      wordBreak: 'break-all',
                    }}
                  >
                    {item.detail}
                  </div>
                </div>

                {item.repairable && item.repairAction ? (
                  <button
                    type="button"
                    className="btn-glass btn-sm"
                    disabled={Boolean(repairingAction)}
                    onClick={() => void handleRepair(item.repairAction!)}
                    style={{ flexShrink: 0 }}
                  >
                    {repairingAction === item.repairAction ? '修复中...' : '安装 / 修复'}
                  </button>
                ) : null}
              </div>
            ))}
          </div>

          {logs.length > 0 ? (
            <pre
              style={{
                marginTop: '14px',
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'rgba(2, 6, 23, 0.85)',
                border: '1px solid rgba(148, 163, 184, 0.2)',
                color: '#7dd3fc',
                fontSize: '11.5px',
                lineHeight: 1.5,
                maxHeight: '160px',
                overflowY: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {logs.join('\n')}
            </pre>
          ) : null}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '14px 20px',
            borderTop: '1px solid rgba(148, 163, 184, 0.16)',
            background: 'rgba(6, 11, 24, 0.7)',
          }}
        >
          <span style={{ fontSize: '12px', color: '#94a3b8' }}>
            自动修复会核验运行目录、密钥文件，并在缺失时自动安装 FFmpeg 与渲染浏览器。
          </span>
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={loading || Boolean(repairingAction) || (!hasRepairable && report?.overall === 'pass')}
            onClick={() => void handleRepair('all')}
          >
            {repairingAction === 'all'
              ? '正在一键修复...'
              : report?.overall === 'pass'
                ? '环境已全部就绪'
                : '一键全部修复'}
          </button>
        </div>
      </div>
    </div>
  );
};
