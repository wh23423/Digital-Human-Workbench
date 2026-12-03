import React, { useMemo, useState } from 'react';
import type { DraftRecord, JobRecord } from '@dh/shared';
import {
  type AvatarClipsProgress,
  type ProjectAvatarClipOutput,
  type ProjectRenderOutput,
  buildStorageDownloadHref,
  formatApiError,
  openLocalFolder,
} from '../api.js';

export interface VideoPreviewStudioProps {
  projectId: string;
  clips: ProjectAvatarClipOutput[];
  renderedOutputs?: ProjectRenderOutput[];
  selectedClipId: string | null;
  onSelectClip: (clipId: string) => void;
  avatarGenProgress: AvatarClipsProgress | null;
  avatarElapsedSec: number;
  canGenerate: boolean;
  busy: string | null;
  onGenerate: () => void;
  draft?: DraftRecord | null;
  timelineDirty?: boolean;
  renderJob?: JobRecord | null;
  renderDownloadUrl?: string | null;
  renderError?: string | null;
  workerOnline?: boolean;
  onSubmitRender?: () => void;
  onRefresh: () => Promise<void> | void;
  onOpenOutputsCenter: () => void;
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

function formatAspect(width: number | null, height: number | null): string {
  if (!width || !height) return '视频成片';
  if (height > width) return '9:16 竖屏';
  if (width > height) return '16:9 横屏';
  return '1:1 方形';
}

const IconDownload: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3v12" />
    <path d="m7 10 5 5 5-5" />
    <path d="M5 21h14" />
  </svg>
);

const IconExternal: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14 4h6v6" />
    <path d="M10 14 20 4" />
    <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
  </svg>
);

const IconFolder: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h5l2 2h8A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11Z" />
  </svg>
);

const IconRefresh: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <path d="M21 3v6h-6" />
  </svg>
);

const IconCopy: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
  </svg>
);

const IconCheck: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

const IconVideo: React.FC = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2.5" y="5" width="14" height="14" rx="2.5" />
    <path d="m16.5 10 5-3v10l-5-3" />
  </svg>
);

export const VideoPreviewStudio: React.FC<VideoPreviewStudioProps> = ({
  projectId,
  clips,
  renderedOutputs = [],
  selectedClipId,
  onSelectClip,
  avatarGenProgress,
  avatarElapsedSec,
  canGenerate,
  busy,
  onGenerate,
  draft,
  timelineDirty = false,
  renderJob,
  renderDownloadUrl,
  renderError,
  workerOnline = true,
  onSubmitRender,
  onRefresh,
  onOpenOutputsCenter,
}) => {
  const [refreshing, setRefreshing] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [folderNotice, setFolderNotice] = useState<string | null>(null);

  const activeClip = useMemo(() => {
    if (clips.length === 0) return null;
    return clips.find((c) => c.id === selectedClipId) ?? clips[0];
  }, [clips, selectedClipId]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleOpenFolder = async () => {
    try {
      const res = await openLocalFolder('avatars', projectId);
      setFolderNotice(`已打开本地目录：${res.relativePath}`);
    } catch (err) {
      setFolderNotice(`打开目录失败：${formatApiError(err)}`);
    }
  };

  const handleCopyPath = async (clip: ProjectAvatarClipOutput) => {
    try {
      await navigator.clipboard.writeText(clip.localPath);
      setCopiedId(clip.id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === clip.id ? null : cur));
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const isRunning = avatarGenProgress?.status === 'running';
  const isRendering =
    renderJob?.status === 'queued' || renderJob?.status === 'running';
  const renderPct = Math.round((renderJob?.progress ?? 0) * 100);
  const latestRender = renderedOutputs[0] ?? null;

  return (
    <section className="glass-card" id="step4-video-preview">
      <div className="card-head">
        <h2>
          <span className="step-num">4</span>
          视频生成预览与成片交付
        </h2>
        <div className="vprev-head-actions">
          {isRunning ? (
            <span className="glass-pill pill-live">
              <span className="dot live-pulse online" />
              生成中 {avatarGenProgress.progress}%
            </span>
          ) : (
            <span className="glass-pill">
              {clips.length > 0 ? `共 ${clips.length} 条成片` : '待生成'}
            </span>
          )}

          <button
            type="button"
            className="btn-glass btn-sm"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            <IconRefresh />
            {refreshing ? '刷新中...' : '刷新'}
          </button>

          <button
            type="button"
            className="btn-glass btn-sm"
            onClick={() => void handleOpenFolder()}
          >
            <IconFolder />
            本地目录
          </button>
        </div>
      </div>

      {isRunning ? (
        <div className="vprev-live-banner" role="status" aria-live="polite">
          <div className="vprev-live-row">
            <strong>
              正在生成数字人视频（第 {Math.max(1, avatarGenProgress.currentClipIndex)}/
              {Math.max(1, avatarGenProgress.totalClips)} 段）
            </strong>
            <span className="vprev-live-meta">
              {avatarGenProgress.progress}% · {avatarElapsedSec.toFixed(1)}s
            </span>
          </div>
          <div className="avatar-progress-track">
            <div
              className="avatar-progress-fill"
              style={{ width: `${avatarGenProgress.progress}%` }}
            />
          </div>
          <div className="vprev-live-detail">{avatarGenProgress.detail}</div>
        </div>
      ) : null}

      {folderNotice ? (
        <div className="avatar-banner tone-info" role="status">
          <span>{folderNotice}</span>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => setFolderNotice(null)}
          >
            关闭
          </button>
        </div>
      ) : null}

      {/* F-11: Final Remotion Render & Subtitle/B-roll/Music Export Bar */}
      <div
        className="vprev-live-banner"
        style={{ marginBottom: 14 }}
        data-testid="step4-render-bar"
      >
        <div className="vprev-live-row" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <strong>最终成片合成导出（烧录字幕 / B-roll 混剪 / 配乐）</strong>
            <span className="muted" style={{ fontSize: 12 }}>
              {draft
                ? `当前草稿版本 Rev.${draft.revision}${timelineDirty ? '（有未保存的字幕/配乐改动，导出时将自动保存）' : ''}`
                : '请先在步骤 3 生成草稿或数字人口播后再导出最终成片'}
              {!workerOnline
                ? '。渲染工作进程未在线，导出按钮已禁用，请先启动 render-worker 或使用包含渲染进程的便携包。'
                : ''}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {onSubmitRender ? (
              <button
                type="button"
                className="btn-glow btn-sm"
                data-testid="step4-submit-render-btn"
                disabled={Boolean(busy) || !draft || isRendering || !workerOnline}
                title={
                  workerOnline
                    ? '把当前草稿合成为最终成片'
                    : '渲染工作进程未在线，请先启动 render-worker'
                }
                onClick={onSubmitRender}
              >
                {isRendering
                  ? `渲染中 ${renderPct}%...`
                  : timelineDirty
                    ? '保存并导出最终成片'
                    : '合成并导出最终成片'}
              </button>
            ) : null}
            {renderDownloadUrl || latestRender?.downloadUrl ? (
              <a
                className="btn-glow btn-glow-success btn-sm"
                data-testid="step4-render-download-link"
                href={buildStorageDownloadHref(
                  renderDownloadUrl || latestRender!.downloadUrl,
                  `final_render_${projectId}.mp4`,
                )}
                download={`final_render_${projectId}.mp4`}
              >
                <IconDownload />
                下载最终成片
              </a>
            ) : null}
          </div>
        </div>
        {isRendering ? (
          <>
            <div className="avatar-progress-track" style={{ marginTop: 8 }}>
              <div
                className="avatar-progress-fill"
                style={{ width: `${Math.max(4, renderPct)}%` }}
              />
            </div>
            <div className="vprev-live-detail">
              任务 {renderJob?.id} · 阶段：{renderJob?.stage || renderJob?.status} · {renderPct}%
            </div>
          </>
        ) : null}
        {renderJob?.status === 'succeeded' ? (
          <div className="vprev-live-detail" style={{ color: 'var(--ok, #34d399)', marginTop: 6 }}>
            最终成片已渲染完成（任务 {renderJob.id}），包含已保存的字幕、B-roll 与配乐。
          </div>
        ) : null}
        {renderError ? (
          <div className="vprev-live-detail" style={{ color: 'var(--danger, #f87171)', marginTop: 6 }}>
            渲染失败：{renderError}
          </div>
        ) : null}
      </div>

      {activeClip ? (
        <div className="vprev-stage">
          <div className="vprev-monitor">
            {activeClip.exists ? (
              <video
                key={activeClip.id}
                src={activeClip.previewUrl}
                controls
                playsInline
                preload="metadata"
                className="vprev-video"
              />
            ) : (
              <div className="vprev-missing">
                <span>本地视频文件已移动或删除</span>
                <code>{activeClip.localPath}</code>
              </div>
            )}
          </div>

          <div className="vprev-inspector">
            <div className="vprev-active-header">
              <div className="vprev-active-title-row">
                <strong title={activeClip.name}>{activeClip.name}</strong>
                <span className="vprev-active-time">{formatTime(activeClip.createdAt)}</span>
              </div>
              <div className="vprev-spec-strip">
                <span className="vprev-spec-pill">
                  {formatAspect(activeClip.width, activeClip.height)}
                </span>
                {activeClip.width && activeClip.height ? (
                  <span className="vprev-spec-pill">
                    {activeClip.width}×{activeClip.height}
                  </span>
                ) : null}
                {activeClip.durationMs ? (
                  <span className="vprev-spec-pill">
                    {(activeClip.durationMs / 1000).toFixed(2)}s
                  </span>
                ) : null}
                <span className="vprev-spec-pill">{formatBytes(activeClip.sizeBytes)}</span>
              </div>
            </div>

            <div className="vprev-path-box">
              <code title={activeClip.localPath}>{activeClip.localPath}</code>
              <button
                type="button"
                className="vprev-copy-btn"
                onClick={() => void handleCopyPath(activeClip)}
                title="复制本地文件路径"
              >
                {copiedId === activeClip.id ? <IconCheck /> : <IconCopy />}
                {copiedId === activeClip.id ? '已复制' : '复制路径'}
              </button>
            </div>

            <div className="vprev-action-row">
              {activeClip.exists ? (
                <>
                  <a
                    className="btn-glow btn-glow-success btn-sm"
                    href={buildStorageDownloadHref(
                      activeClip.previewUrl,
                      `${activeClip.name.replace(/\.mp4$/i, '')}.mp4`,
                    )}
                    download={`${activeClip.name.replace(/\.mp4$/i, '')}.mp4`}
                  >
                    <IconDownload />
                    下载 MP4 成片
                  </a>
                  <a
                    className="btn-glass btn-sm"
                    href={activeClip.previewUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <IconExternal />
                    新窗口播放
                  </a>
                </>
              ) : null}
              <button
                type="button"
                className="btn-glass btn-sm"
                onClick={onOpenOutputsCenter}
              >
                全部成品 ({clips.length})
              </button>
            </div>

            <div className="vprev-playlist">
              <div className="vprev-playlist-head">
                <span>已生成视频列表</span>
                <span className="muted">点击切换预览</span>
              </div>
              <div className="vprev-playlist-items" role="listbox" aria-label="已生成数字人视频列表">
                {clips.map((clip, idx) => {
                  const selected = clip.id === activeClip.id;
                  return (
                    <button
                      key={clip.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`vprev-clip-row ${selected ? 'is-selected' : ''}`}
                      onClick={() => onSelectClip(clip.id)}
                    >
                      <span className="vprev-clip-index">#{clips.length - idx}</span>
                      <div className="vprev-clip-info">
                        <span className="vprev-clip-name">{clip.name}</span>
                        <span className="vprev-clip-sub">
                          {clip.durationMs ? `${(clip.durationMs / 1000).toFixed(1)}s` : '—'}
                          {clip.width && clip.height ? ` · ${clip.width}×${clip.height}` : ''}
                          {' · '}
                          {formatTime(clip.createdAt)}
                        </span>
                      </div>
                      {selected ? (
                        <span className="vprev-clip-badge">预览中</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="vprev-empty">
          <div className="vprev-empty-icon">
            <IconVideo />
          </div>
          <div className="vprev-empty-copy">
            <strong>暂无可预览的数字人视频</strong>
            <span>
              在步骤 3 选定形象与语音并点击「一键生成数字人口播」，成片会自动出现在这里供播放、核对与下载。
            </span>
          </div>
          <button
            type="button"
            className="btn-glow btn-sm"
            disabled={Boolean(busy) || !canGenerate}
            onClick={onGenerate}
          >
            立即生成首条视频
          </button>
        </div>
      )}
    </section>
  );
};
