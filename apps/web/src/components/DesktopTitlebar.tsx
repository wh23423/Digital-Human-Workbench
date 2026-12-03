import React, { useCallback, useEffect, useState } from 'react';

export interface DesktopShellBridge {
  isDesktop: boolean;
  platform: string;
  isMaximized: boolean;
  minimize: () => void;
  toggleMaximize: () => void;
  close: () => void;
  startDrag: () => void;
  reload: () => void;
  openExternal: (url: string) => void;
}

declare global {
  interface Window {
    __DH_DESKTOP__?: DesktopShellBridge;
  }
}

export function getDesktopBridge(): DesktopShellBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.__DH_DESKTOP__;
  return bridge?.isDesktop ? bridge : null;
}

interface DesktopTitlebarProps {
  busy?: string | null;
}

export const DesktopTitlebar: React.FC<DesktopTitlebarProps> = ({ busy }) => {
  const bridge = getDesktopBridge();
  const [isMaximized, setIsMaximized] = useState<boolean>(
    () => Boolean(bridge?.isMaximized),
  );

  useEffect(() => {
    if (!bridge) return;
    setIsMaximized(Boolean(bridge.isMaximized));
    const onState = (event: Event) => {
      const custom = event as CustomEvent<{ isMaximized?: boolean }>;
      if (typeof custom.detail?.isMaximized === 'boolean') {
        setIsMaximized(custom.detail.isMaximized);
      } else {
        setIsMaximized(Boolean(window.__DH_DESKTOP__?.isMaximized));
      }
    };
    window.addEventListener('dh-window-state', onState);
    return () => window.removeEventListener('dh-window-state', onState);
  }, [bridge]);

  const handleBarMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!bridge || e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a, input, select, [data-no-drag]')) {
        return;
      }
      e.preventDefault();
      if (e.detail >= 2) {
        bridge.toggleMaximize();
      } else {
        bridge.startDrag();
      }
    },
    [bridge],
  );

  if (!bridge) return null;

  return (
    <div
      className="desktop-titlebar"
      data-testid="desktop-titlebar"
      onMouseDown={handleBarMouseDown}
    >
      <div className="desktop-titlebar-brand">
        <span className="desktop-titlebar-mark" aria-hidden="true">
          DH
        </span>
        <span className="desktop-titlebar-title">
          数字人工作台 · 语音与视频创作端
        </span>
        <span className="desktop-titlebar-sep" aria-hidden="true" />
        <span className="desktop-titlebar-sub">
          E:\DigitalHumanRuntime · Breeze TTS 2 GPU + HeyGen
        </span>
        {busy ? (
          <span className="desktop-titlebar-busy" title={busy}>
            <span className="desktop-titlebar-busy-dot" aria-hidden="true" />
            <span>{busy}</span>
          </span>
        ) : null}
      </div>

      <div className="desktop-titlebar-drag-spacer" aria-hidden="true" />

      <div className="desktop-titlebar-controls" data-no-drag="1">
        <button
          type="button"
          className="desktop-win-btn"
          aria-label="最小化"
          title="最小化"
          onClick={() => bridge.minimize()}
        >
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M2 6.25h8"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
          </svg>
        </button>

        <button
          type="button"
          className="desktop-win-btn"
          aria-label={isMaximized ? '向下还原' : '最大化'}
          title={isMaximized ? '向下还原' : '最大化'}
          onClick={() => bridge.toggleMaximize()}
        >
          {isMaximized ? (
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <rect
                x="2.2"
                y="3.8"
                width="6"
                height="6"
                rx="1.2"
                stroke="currentColor"
                strokeWidth="1.25"
              />
              <path
                d="M4.2 3.8V3.2c0-.66.54-1.2 1.2-1.2h3.4c.66 0 1.2.54 1.2 1.2v3.4c0 .66-.54 1.2-1.2 1.2h-.6"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
              />
            </svg>
          ) : (
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <rect
                x="2.25"
                y="2.25"
                width="7.5"
                height="7.5"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.3"
              />
            </svg>
          )}
        </button>

        <button
          type="button"
          className="desktop-win-btn desktop-win-btn-close"
          aria-label="关闭工作台"
          title="关闭"
          onClick={() => bridge.close()}
        >
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
};
