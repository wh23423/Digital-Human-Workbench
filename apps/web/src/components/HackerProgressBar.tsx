import React, { useEffect, useMemo, useState } from 'react';
import type { SystemMetrics } from '../api.js';

export interface HackerSynthState {
  active: boolean;
  status: 'idle' | 'running' | 'completed' | 'failed';
  requestId: string;
  engineLabel: string;
  modeLabel: string;
  stage: string;
  progress: number;
  logs: string[];
  startedAt: number;
  finishedAt: number | null;
  seed: number;
  cfgScale: number;
  temperature: number;
  depthTemperature?: number;
  repetitionPenalty?: number;
  speed?: number;
  summaryText?: string;
}

interface HackerProgressBarProps {
  state: HackerSynthState;
  metrics: SystemMetrics | null;
  onDismiss?: () => void;
}

const TOTAL_SEGMENTS = 28;
const HEX_CHARS = '0123456789ABCDEF';

function makeHexBurst(tick: number): string {
  let out = '';
  let v = (tick * 2654435761) >>> 0;
  for (let i = 0; i < 4; i++) {
    let word = '';
    for (let j = 0; j < 4; j++) {
      v = ((v * 1664525 + 1013904223) >>> 0);
      word += HEX_CHARS[(v >>> 28) & 15];
    }
    out += (i > 0 ? ' ' : '') + word;
  }
  return out;
}

function fmtElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  const secs = Math.floor(safe / 1000);
  const mins = Math.floor(secs / 60);
  const remSec = secs % 60;
  const centis = Math.floor((safe % 1000) / 10);
  return `${String(mins).padStart(2, '0')}:${String(remSec).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

const STAGE_BADGES: Record<string, string> = {
  init: 'BOOT',
  loading_model: 'VRAM_MOUNT',
  synthesizing: 'NEURAL_DECODE',
  probing: 'WAV_PROBE',
  aligning: 'TIMECODE_SYNC',
  completed: 'COMMIT_OK',
  failed: 'ERR_ABORT',
};

export const HackerProgressBar: React.FC<HackerProgressBarProps> = ({
  state,
  metrics,
  onDismiss,
}) => {
  const [now, setNow] = useState(() => Date.now());
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (state.status !== 'running') return;
    const id = window.setInterval(() => {
      setNow(Date.now());
      setTick((t) => (t + 1) % 10000);
    }, 90);
    return () => window.clearInterval(id);
  }, [state.status]);

  const elapsedMs = useMemo(() => {
    if (state.status === 'running') {
      return Math.max(0, now - state.startedAt);
    }
    if (state.finishedAt) {
      return Math.max(0, state.finishedAt - state.startedAt);
    }
    return 0;
  }, [now, state.finishedAt, state.startedAt, state.status]);

  // Smooth asymptotic progress interpolation while server is inside a long stage
  const displayProgress = useMemo(() => {
    if (state.status === 'completed') return 100;
    if (state.status === 'failed') return Math.max(12, Math.min(99, state.progress));
    const base = state.progress;
    const ceiling =
      state.stage === 'loading_model'
        ? 40
        : state.stage === 'synthesizing'
          ? 87
          : state.stage === 'probing'
            ? 94
            : state.stage === 'aligning'
              ? 98
              : 18;
    if (base >= ceiling) return Math.min(99, base);
    const sec = elapsedMs / 1000;
    const ease = 1 - Math.exp(-sec / 7.5);
    return Math.min(ceiling, base + (ceiling - base) * ease);
  }, [elapsedMs, state.progress, state.stage, state.status]);

  const filledSegments = Math.round((displayProgress / 100) * TOTAL_SEGMENTS);
  const stageBadge = STAGE_BADGES[state.stage] ?? state.stage.toUpperCase();
  const visibleLogs = state.logs.slice(-3);
  const hexBurst = useMemo(() => makeHexBurst(tick + state.seed), [tick, state.seed]);

  if (state.status === 'idle') return null;

  return (
    <div
      className={`hacker-console status-${state.status}`}
      role="status"
      aria-live="polite"
    >
      <div className="hacker-scanlines" aria-hidden="true" />

      <div className="hacker-head">
        <div className="hacker-title-group">
          <span className={`hacker-beacon ${state.status}`} aria-hidden="true" />
          <span className="hacker-target">
            TTS://{state.engineLabel}
          </span>
          <span className="hacker-badge">[{stageBadge}]</span>
          <span className="hacker-meta-dim">
            {state.modeLabel} · SEED:0x{state.seed.toString(16).toUpperCase().padStart(4, '0')}
          </span>
        </div>

        <div className="hacker-telemetry-group">
          {metrics?.gpuAvailable ? (
            <span className="hacker-hw-pill">
              GPU {metrics.gpuUtilPercent ?? 0}% · {((metrics.vramUsedMb ?? 0) / 1024).toFixed(1)}G
            </span>
          ) : null}
          <span className="hacker-clock">T+{fmtElapsed(elapsedMs)}</span>
          <span className="hacker-pct">{displayProgress.toFixed(1)}%</span>
          {state.status !== 'running' && onDismiss ? (
            <button
              type="button"
              className="hacker-close"
              onClick={onDismiss}
              aria-label="收起终端进度"
              title="收起终端进度"
            >
              ×
            </button>
          ) : null}
        </div>
      </div>

      <div
        className="hacker-bar-frame"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(displayProgress)}
        aria-label="语音合成进度"
      >
        <div className="hacker-segments">
          {Array.from({ length: TOTAL_SEGMENTS }, (_, idx) => {
            const isFilled = idx < filledSegments;
            const isLead = state.status === 'running' && idx === Math.max(0, filledSegments - 1);
            return (
              <span
                key={idx}
                className={`hacker-seg ${isFilled ? 'filled' : ''} ${isLead ? 'lead' : ''}`}
              />
            );
          })}
        </div>
        {state.status === 'running' ? <div className="hacker-sweep" aria-hidden="true" /> : null}
      </div>

      <div className="hacker-log-box">
        {visibleLogs.map((line, i) => (
          <div key={`${i}-${line}`} className="hacker-log-line">
            <span className="hacker-addr">0x{((i + 1) * 16 + 256).toString(16).toUpperCase()}</span>
            <span className="hacker-prompt">&gt;</span>
            <span className="hacker-msg">{line}</span>
          </div>
        ))}
        {state.status === 'running' ? (
          <div className="hacker-log-line active-stream">
            <span className="hacker-addr">STREAM</span>
            <span className="hacker-prompt">::</span>
            <span className="hacker-msg">
              {hexBurst} · CFG={state.cfgScale.toFixed(1)} TEMP={state.temperature.toFixed(2)}
              {state.depthTemperature != null ? ` DEPTH=${state.depthTemperature.toFixed(2)}` : ''}
              {state.repetitionPenalty != null ? ` REP=${state.repetitionPenalty.toFixed(2)}` : ''}
              {state.speed != null && Math.abs(state.speed - 1.0) >= 0.01 ? ` SPD=${state.speed.toFixed(2)}x` : ''}
              <span className="hacker-cursor" aria-hidden="true" />
            </span>
          </div>
        ) : state.summaryText ? (
          <div className="hacker-log-line summary-line">
            <span className="hacker-addr">RESULT</span>
            <span className="hacker-prompt">::</span>
            <span className="hacker-msg">{state.summaryText}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
};
