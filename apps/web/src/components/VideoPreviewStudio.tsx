import React, { useEffect, useMemo, useState } from 'react';
import {
  type AvatarClipsProgress,
  type ProjectAvatarClipOutput,
  type ProjectVoiceClipOutput,
  buildStorageDownloadHref,
  formatApiError,
  openLocalFolder,
} from '../api.js';

export interface VideoPreviewStudioProps {
  projectId: string;
  clips: ProjectAvatarClipOutput[];
  voiceClips: ProjectVoiceClipOutput[];
  selectedClipId: string | null;
  onSelectClip: (clipId: string) => void;
  selectedVoiceId: string | null;
  onSelectVoice: (voiceId: string) => void;
  onUseVoiceInStep3: (voiceId: string) => void;
  onGoToVoiceStudio: () => void;
  avatarGenProgress: AvatarClipsProgress | null;
  avatarElapsedSec: number;
  canGenerate: boolean;
  busy: string | null;
  onGenerate: () => void;
  onRefresh: () => Promise<void> | void;
  onOpenOutputsCenter: (tab: 'avatars' | 'voices') => void;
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
  if (!width || !height) return '数字人视频';
  if (height > width) return '9:16 竖屏';
  if (width > height) return '16:9 横屏';
  return '1:1 方形';
}

function formatAudioFormat(mimeType: string, name: string): string {
  const lower = (name || mimeType || '').toLowerCase();
  if (lower.includes('wav')) return 'WAV 音频';
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'MP3 音频';
  if (lower.includes('m4a') || lower.includes('mp4')) return 'M4A 音频';
  if (lower.includes('ogg')) return 'OGG 音频';
  return '口播语音';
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

const IconWaveform: React.FC<{ size?: number }> = ({ size = 18 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
    <path d="M4 10v4" />
    <path d="M8 7v10" />
    <path d="M12 4v16" />
    <path d="M16 7v10" />
    <path d="M20 10v4" />
  </svg>
);

export const VideoPreviewStudio: React.FC<VideoPreviewStudioProps> = ({
  projectId,
  clips,
  voiceClips,
  selectedClipId,
  onSelectClip,
  selectedVoiceId,
  onSelectVoice,
  onUseVoiceInStep3,
  onGoToVoiceStudio,
  avatarGenProgress,
  avatarElapsedSec,
  canGenerate,
  busy,
  onGenerate,
  onRefresh,
  onOpenOutputsCenter,
}) => {
  const [activeTab, setActiveTab] = useState<'avatars' | 'voices'>(() =>
    clips.length === 0 && voiceClips.length > 0 ? 'voices' : 'avatars',
  );
  const [userPickedTab, setUserPickedTab] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [folderNotice, setFolderNotice] = useState<string | null>(null);

  useEffect(() => {
    setFolderNotice(null);
    setUserPickedTab(false);
  }, [projectId]);

  useEffect(() => {
    if (userPickedTab) return;
    if (clips.length > 0) {
      setActiveTab('avatars');
    } else if (voiceClips.length > 0) {
      setActiveTab('voices');
    }
  }, [clips.length, voiceClips.length, userPickedTab]);

  const activeClip = useMemo(() => {
    if (clips.length === 0) return null;
    return clips.find((c) => c.id === selectedClipId) ?? clips[0];
  }, [clips, selectedClipId]);

  const activeVoice = useMemo(() => {
    if (voiceClips.length === 0) return null;
    return voiceClips.find((v) => v.id === selectedVoiceId) ?? voiceClips[0];
  }, [voiceClips, selectedVoiceId]);

  const handleSelectTab = (tab: 'avatars' | 'voices') => {
    setUserPickedTab(true);
    setActiveTab(tab);
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleOpenFolder = async (
    target: 'avatars' | 'narrations',
    assetId?: string,
  ) => {
    try {
      const res = await openLocalFolder(target, projectId, assetId);
      setFolderNotice(`已在文件夹中打开：${res.relativePath}`);
    } catch (err) {
      setFolderNotice(`打开文件夹失败：${formatApiError(err)}`);
    }
  };

  const handleCopyPath = async (id: string, localPath: string) => {
    try {
      await navigator.clipboard.writeText(localPath);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const isRunning = avatarGenProgress?.status === 'running';

  return (
    <section className="glass-card" id="step4-video-preview">
      <div className="card-head">
        <h2>
          <span className="step-num">4</span>
          生成语音与数字人预览
        </h2>
        <div className="vprev-head-actions">
          {isRunning ? (
            <span className="glass-pill pill-live">
              <span className="dot live-pulse online" />
              生成中 {avatarGenProgress.progress}%
            </span>
          ) : (
            <span className="glass-pill">
              视频 {clips.length} · 语音 {voiceClips.length}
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
            data-testid="step4-open-folder-btn"
            onClick={() =>
              void handleOpenFolder(
                activeTab === 'voices' ? 'narrations' : 'avatars',
                activeTab === 'voices' ? activeVoice?.id : activeClip?.id,
              )
            }
          >
            <IconFolder />
            打开目录
          </button>
        </div>
      </div>

      <div className="vprev-toolbar">
        <div className="vprev-mode-tabs" role="tablist" aria-label="切换预览内容">
          <button
            type="button"
            role="tab"
            data-testid="step4-tab-avatars"
            aria-selected={activeTab === 'avatars'}
            className={`vprev-mode-tab ${activeTab === 'avatars' ? 'is-active' : ''}`}
            onClick={() => handleSelectTab('avatars')}
          >
            <IconVideo />
            <span>数字人视频</span>
            <span className="vprev-tab-count">{clips.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            data-testid="step4-tab-voices"
            aria-selected={activeTab === 'voices'}
            className={`vprev-mode-tab ${activeTab === 'voices' ? 'is-active' : ''}`}
            onClick={() => handleSelectTab('voices')}
          >
            <IconWaveform size={15} />
            <span>生成语音</span>
            <span className="vprev-tab-count">{voiceClips.length}</span>
          </button>
        </div>

        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => onOpenOutputsCenter(activeTab)}
        >
          查看全部历史产物 ({clips.length + voiceClips.length})
        </button>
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

      {activeTab === 'avatars' ? (
        activeClip ? (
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
                  onClick={() => void handleCopyPath(activeClip.id, activeClip.localPath)}
                  title="复制本地文件路径"
                >
                  {copiedId === activeClip.id ? <IconCheck /> : <IconCopy />}
                  {copiedId === activeClip.id ? '已复制' : '复制路径'}
                </button>
              </div>

              <div className="vprev-action-row">
                <button
                  type="button"
                  className="btn-glow btn-sm"
                  onClick={() => void handleOpenFolder('avatars', activeClip.id)}
                >
                  <IconFolder />
                  在文件夹中打开
                </button>
                {activeClip.exists ? (
                  <>
                    <a
                      className="btn-glow btn-glow-success btn-sm"
                      href={buildStorageDownloadHref(
                        activeClip.previewUrl,
                        `${activeClip.name.replace(/\.mp4$/i, '')}.mp4`,
                        '.mp4',
                      )}
                      download={`${activeClip.name.replace(/\.mp4$/i, '')}.mp4`}
                    >
                      <IconDownload />
                      下载 MP4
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
              </div>

              <div className="vprev-playlist">
                <div className="vprev-playlist-head">
                  <span>已生成数字人视频</span>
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
                在步骤 3 选定形象与语音并点击「一键生成数字人口播」，生成的视频会自动出现在这里供预览、下载或在文件夹中打开。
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
        )
      ) : activeVoice ? (
        <div className="vprev-stage">
          <div className="vprev-monitor is-audio">
            {activeVoice.exists ? (
              <div className="vprev-audio-console">
                <div className="vprev-audio-glyph" aria-hidden="true">
                  <IconWaveform size={34} />
                </div>
                <div className="vprev-audio-title" title={activeVoice.name}>
                  {activeVoice.name}
                </div>
                <div className="vprev-audio-dur">
                  {activeVoice.durationMs
                    ? `${(activeVoice.durationMs / 1000).toFixed(2)} 秒`
                    : '已就绪'}
                </div>
                <audio
                  key={activeVoice.id}
                  src={activeVoice.previewUrl}
                  controls
                  preload="metadata"
                  className="vprev-audio-player"
                />
              </div>
            ) : (
              <div className="vprev-missing">
                <span>本地语音文件已移动或删除</span>
                <code>{activeVoice.localPath}</code>
              </div>
            )}
          </div>

          <div className="vprev-inspector">
            <div className="vprev-active-header">
              <div className="vprev-active-title-row">
                <strong title={activeVoice.name}>{activeVoice.name}</strong>
                <span className="vprev-active-time">{formatTime(activeVoice.createdAt)}</span>
              </div>
              <div className="vprev-spec-strip">
                <span className="vprev-spec-pill">
                  {formatAudioFormat(activeVoice.mimeType, activeVoice.name)}
                </span>
                {activeVoice.durationMs ? (
                  <span className="vprev-spec-pill">
                    {(activeVoice.durationMs / 1000).toFixed(2)}s
                  </span>
                ) : null}
                <span className="vprev-spec-pill">{formatBytes(activeVoice.sizeBytes)}</span>
              </div>
            </div>

            <div className="vprev-path-box">
              <code title={activeVoice.localPath}>{activeVoice.localPath}</code>
              <button
                type="button"
                className="vprev-copy-btn"
                onClick={() => void handleCopyPath(activeVoice.id, activeVoice.localPath)}
                title="复制本地文件路径"
              >
                {copiedId === activeVoice.id ? <IconCheck /> : <IconCopy />}
                {copiedId === activeVoice.id ? '已复制' : '复制路径'}
              </button>
            </div>

            <div className="vprev-action-row">
              <button
                type="button"
                className="btn-glow btn-sm"
                onClick={() => void handleOpenFolder('narrations', activeVoice.id)}
              >
                <IconFolder />
                在文件夹中打开
              </button>
              {activeVoice.exists ? (
                <a
                  className="btn-glow btn-glow-success btn-sm"
                  href={buildStorageDownloadHref(activeVoice.previewUrl, activeVoice.name, '.wav')}
                  download={activeVoice.name}
                >
                  <IconDownload />
                  下载语音
                </a>
              ) : null}
              <button
                type="button"
                className="btn-glass btn-sm"
                onClick={() => onUseVoiceInStep3(activeVoice.id)}
              >
                用于步骤 3 生成数字人
              </button>
            </div>

            <div className="vprev-playlist">
              <div className="vprev-playlist-head">
                <span>已生成语音列表</span>
                <span className="muted">点击切换试听</span>
              </div>
              <div className="vprev-playlist-items" role="listbox" aria-label="已生成语音列表">
                {voiceClips.map((voice, idx) => {
                  const selected = voice.id === activeVoice.id;
                  return (
                    <button
                      key={voice.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`vprev-clip-row ${selected ? 'is-selected' : ''}`}
                      onClick={() => onSelectVoice(voice.id)}
                    >
                      <span className="vprev-clip-index">#{voiceClips.length - idx}</span>
                      <div className="vprev-clip-info">
                        <span className="vprev-clip-name">{voice.name}</span>
                        <span className="vprev-clip-sub">
                          {voice.durationMs ? `${(voice.durationMs / 1000).toFixed(1)}s` : '—'}
                          {' · '}
                          {formatBytes(voice.sizeBytes)}
                          {' · '}
                          {formatTime(voice.createdAt)}
                        </span>
                      </div>
                      {selected ? (
                        <span className="vprev-clip-badge">试听中</span>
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
            <IconWaveform />
          </div>
          <div className="vprev-empty-copy">
            <strong>暂无可预览的生成语音</strong>
            <span>
              在步骤 2「Breeze TTS 2 语音工作室」输入台词并合成口播，生成的音频会自动出现在这里供试听、下载或在文件夹中打开。
            </span>
          </div>
          <button
            type="button"
            className="btn-glow btn-sm"
            onClick={onGoToVoiceStudio}
          >
            前往步骤 2 生成语音
          </button>
        </div>
      )}
    </section>
  );
};
