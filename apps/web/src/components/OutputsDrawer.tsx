import React, { useEffect, useState } from 'react';
import { useDrawerFocusTrap } from '../hooks/useDrawerFocusTrap.js';
import {
  type ProjectOutputsResponse,
  buildStorageDownloadHref,
  formatApiError,
  openLocalFolder,
} from '../api.js';

export interface OutputsDrawerProps {
  open: boolean;
  projectId: string;
  outputs: ProjectOutputsResponse | null;
  initialTab?: 'renders' | 'avatars';
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export const OutputsDrawer: React.FC<OutputsDrawerProps> = ({
  open,
  projectId,
  outputs,
  initialTab = 'avatars',
  onClose,
  onRefresh,
}) => {
  const [tab, setTab] = useState<'renders' | 'avatars'>(initialTab);
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setNotice(null);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  const drawerRef = useDrawerFocusTrap(open);
  if (!open) return null;

  const renders = outputs?.renders ?? [];
  const avatarClips = (outputs?.avatarClips ?? []).filter(
    (c) =>
      c.mimeType?.startsWith('video/') ||
      /\.(mp4|webm|mov|mkv)$/i.test(c.name || c.localPath || ''),
  );

  const handleOpenFolder = async (target: 'renders' | 'avatars' | 'storage') => {
    try {
      const res = await openLocalFolder(target, projectId);
      setNotice(`已在系统文件管理器中打开：${res.relativePath}`);
    } catch (err) {
      setNotice(`打开目录失败：${formatApiError(err)}`);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div
      ref={drawerRef}
      tabIndex={-1}
      className="agent-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="生成成品中心"
      onClick={onClose}
    >
      <div
        className="agent-drawer outputs-drawer"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="agent-drawer-head">
          <div className="agent-drawer-title">
            <span className="agent-title-dot" />
            <div>
              <h2>生成成品中心</h2>
              <div className="muted" style={{ fontSize: 12 }}>
                数字人口播视频（{avatarClips.length}）
                {renders.length > 0 ? ` · 历史归档成片（${renders.length}）` : ''}
              </div>
            </div>
          </div>
          <div className="agent-drawer-head-actions">
            <button
              type="button"
              className="btn-glass btn-sm"
              disabled={refreshing}
              onClick={handleRefresh}
            >
              {refreshing ? '刷新中...' : '刷新列表'}
            </button>
            <button type="button" className="btn-ghost btn-sm" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>

        <div className="agent-drawer-body">
          <div className="outputs-toolbar">
            <div className="asset-filter-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'avatars'}
                className={tab === 'avatars' ? 'active' : ''}
                onClick={() => setTab('avatars')}
              >
                数字人口播视频 ({avatarClips.length})
              </button>
              {renders.length > 0 ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'renders'}
                  className={tab === 'renders' ? 'active' : ''}
                  onClick={() => setTab('renders')}
                >
                  历史归档成片 ({renders.length})
                </button>
              ) : null}
            </div>

            <button
              type="button"
              className="btn-glass btn-sm"
              onClick={() => handleOpenFolder(tab === 'renders' ? 'renders' : 'avatars')}
            >
              打开本地文件夹 ↗
            </button>
          </div>

          {notice ? (
            <div className="avatar-banner tone-info" role="status">
              <span>{notice}</span>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setNotice(null)}
              >
                关闭
              </button>
            </div>
          ) : null}

          {tab === 'avatars' ? (
            avatarClips.length === 0 ? (
              <div className="avatar-empty-state">
                暂无生成的数字人口播视频。请在步骤 3 点击「一键生成数字人口播」。
              </div>
            ) : (
              <div className="outputs-list">
                {avatarClips.map((clip) => (
                  <div key={clip.id} className="output-item-card">
                    <div className="output-item-video">
                      <video
                        src={clip.previewUrl}
                        controls
                        playsInline
                        preload="none"
                      />
                    </div>
                    <div className="output-item-meta">
                      <div className="output-item-head">
                        <strong title={clip.name}>{clip.name}</strong>
                        <span className="muted">{formatTime(clip.createdAt)}</span>
                      </div>
                      <div className="output-item-sub muted">
                        <span>{clip.id}</span>
                        {clip.width && clip.height ? (
                          <span> · {clip.width}×{clip.height}</span>
                        ) : null}
                        {clip.durationMs ? (
                          <span> · {(clip.durationMs / 1000).toFixed(2)}s</span>
                        ) : null}
                        <span> · {formatBytes(clip.sizeBytes)}</span>
                      </div>
                      <div className="output-item-path">
                        <code>{clip.localPath}</code>
                      </div>
                      <div className="output-item-actions">
                        <a
                          className="btn-glow btn-xs"
                          href={buildStorageDownloadHref(
                            clip.previewUrl,
                            `${clip.name.replace(/\.mp4$/i, '')}.mp4`,
                          )}
                          download={`${clip.name.replace(/\.mp4$/i, '')}.mp4`}
                        >
                          下载视频
                        </a>
                        <a
                          className="btn-glass btn-xs"
                          href={clip.previewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          新窗口播放 ↗
                        </a>
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          onClick={() => handleOpenFolder('avatars')}
                        >
                          定位文件夹
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : renders.length === 0 ? (
            <div className="avatar-empty-state">
              暂无历史归档成片。
            </div>
          ) : (
            <div className="outputs-list">
              {renders.map((r) => (
                <div key={r.jobId} className="output-item-card">
                  <div className="output-item-video">
                    {r.exists ? (
                      <video
                        src={r.downloadUrl}
                        controls
                        playsInline
                        preload="metadata"
                      />
                    ) : (
                      <div className="muted">本地文件不存在</div>
                    )}
                  </div>
                  <div className="output-item-meta">
                    <div className="output-item-head">
                      <strong>
                        完整成片 MP4
                        {r.draftRevision ? ` · Revision #${r.draftRevision}` : ''}
                      </strong>
                      <span className="muted">{formatTime(r.createdAt)}</span>
                    </div>
                    <div className="output-item-sub muted">
                      <span>{r.jobId}</span>
                      <span> · {formatBytes(r.sizeBytes)}</span>
                    </div>
                    <div className="output-item-path">
                      <code>{r.localPath}</code>
                    </div>
                    <div className="output-item-actions">
                      <a
                        className="btn-glow btn-xs"
                        href={buildStorageDownloadHref(
                          r.downloadUrl,
                          `digital-human-rev${r.draftRevision ?? 'out'}.mp4`,
                        )}
                        download={`digital-human-rev${r.draftRevision ?? 'out'}.mp4`}
                      >
                        下载成片 MP4
                      </a>
                      <a
                        className="btn-glass btn-xs"
                        href={r.downloadUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        新窗口播放 ↗
                      </a>
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => handleOpenFolder('renders')}
                      >
                        定位文件夹
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
