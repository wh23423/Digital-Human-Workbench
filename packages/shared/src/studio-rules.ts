import type { AssetKind, AvatarChannel } from './types.js';

export type MediaFamily = 'image' | 'audio' | 'video' | 'unknown';

export const DEFAULT_UPLOAD_KIND = 'portrait' as const;

export function heygenConfiguredForChannel(status: string | null | undefined): boolean {
  return Boolean(status && status !== 'unconfigured');
}

/** Block paid generation when the channel would call HeyGen and preflight already listed blockers. */
export function generationBlockedByPreflight(input: {
  channel: AvatarChannel | string;
  blockers: readonly string[];
  heygenConfigured: boolean;
}): boolean {
  if (input.blockers.length === 0) return false;
  if (input.channel === 'heygen-direct') return true;
  if (input.channel === 'auto') return input.heygenConfigured;
  return false;
}

export function paidGenerationNeedsConfirm(input: {
  channel: AvatarChannel | string;
  heygenConfigured: boolean;
}): boolean {
  if (input.channel === 'local-ffmpeg') return false;
  if (input.channel === 'auto') return input.heygenConfigured;
  return input.channel === 'heygen-direct' || input.channel === 'fal-heygen';
}

export function paidGenerationConfirmText(input: {
  channel: string;
  estimatedCredits: number;
  estimatedUsd: number;
}): string {
  const channelName =
    input.channel === 'heygen-direct'
      ? 'HeyGen 直连'
      : input.channel === 'fal-heygen'
        ? 'Fal HeyGen'
        : '自动通道（优先 HeyGen）';
  const credits = Number.isFinite(input.estimatedCredits) ? input.estimatedCredits : 0;
  const usd = Number.isFinite(input.estimatedUsd) ? input.estimatedUsd : 0;
  return `即将使用${channelName}生成数字人口播，预计消耗 ${credits} 积分（约 $${usd.toFixed(2)}）。确认后才会提交，是否继续？`;
}

export function isSaveShortcut(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
}): boolean {
  return (event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S');
}

export function isGenerateShortcut(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
}): boolean {
  return (event.ctrlKey || event.metaKey) && event.key === 'Enter';
}

export function assetKindMatchesMedia(kind: AssetKind | string, family: MediaFamily): boolean {
  if (family === 'unknown') return false;
  if (kind === 'portrait') return family === 'image' || family === 'video';
  if (kind === 'image') return family === 'image';
  if (kind === 'broll' || kind === 'avatar') return family === 'video';
  if (kind === 'audio' || kind === 'music' || kind === 'narration') return family === 'audio';
  return false;
}

const KIND_LABEL: Record<string, string> = {
  portrait: '形象图',
  image: '图片',
  broll: '录屏',
  avatar: '数字人视频',
  audio: '人声音频',
  music: '背景配乐',
  narration: '口播音频',
};

const FAMILY_LABEL: Record<MediaFamily, string> = {
  image: '图片',
  audio: '音频',
  video: '视频',
  unknown: '无法识别的文件',
};

export function kindMismatchMessage(kind: string, family: MediaFamily): string {
  return `文件实际是${FAMILY_LABEL[family]}，不能作为「${KIND_LABEL[kind] || kind}」入库。请改上传类型后再试。`;
}

export function declaredMimeMatchesKind(kind: string, mimeType: string): boolean {
  const mime = (mimeType || '').toLowerCase();
  if (!mime || mime === 'application/octet-stream') return true;
  const family: MediaFamily = mime.startsWith('image/')
    ? 'image'
    : mime.startsWith('audio/')
      ? 'audio'
      : mime.startsWith('video/')
        ? 'video'
        : 'unknown';
  if (family === 'unknown') return true;
  return assetKindMatchesMedia(kind, family);
}

export function classifyProbedMedia(input: {
  isStaticImage: boolean;
  hasVideo: boolean;
  hasAudio: boolean;
}): MediaFamily {
  if (input.isStaticImage) return 'image';
  if (input.hasVideo) return 'video';
  if (input.hasAudio) return 'audio';
  return 'unknown';
}

export function canonicalMimeForFamily(
  family: MediaFamily,
  declaredMime: string,
): string {
  const declared = (declaredMime || '').toLowerCase();
  if (family === 'image' && declared.startsWith('image/')) return declaredMime;
  if (family === 'audio' && declared.startsWith('audio/')) return declaredMime;
  if (family === 'video' && declared.startsWith('video/')) return declaredMime;
  if (family === 'image') return 'image/png';
  if (family === 'audio') return 'audio/wav';
  if (family === 'video') return 'video/mp4';
  return declaredMime || 'application/octet-stream';
}

export function mapClipProgressToOverall(
  seq: number,
  total: number,
  clipProgress: number,
): number {
  const count = Math.max(1, total);
  const start = 12 + (seq / count) * 80;
  const span = 80 / count;
  const pct = Math.max(0, Math.min(100, clipProgress));
  return Math.round(start + (pct / 100) * span);
}

export function tickProgressWithinStage(current: number, ceiling: number): number {
  if (current >= ceiling) return Math.round(current);
  return Math.min(ceiling, Math.round(current) + 1);
}

/** Clip length HeyGen should be judged on: the stored audio, not a timeline padded up to 2s. */
export function heygenClipDurationSec(input: {
  startFrame: number;
  endFrame: number;
  fps: number;
  narrationDurationMs?: number | null;
}): number {
  const fps = input.fps > 0 ? input.fps : 30;
  const frameSec = Math.max(0, (input.endFrame - input.startFrame) / fps);
  const assetSec = (input.narrationDurationMs ?? 0) / 1000;
  if (assetSec > 0) return Math.min(frameSec, assetSec);
  return frameSec;
}

export function heygenDurationBlocker(
  durationSec: number,
  range: { min: number; max: number } = { min: 2, max: 60 },
): string | null {
  if (!Number.isFinite(durationSec) || durationSec < range.min || durationSec > range.max) {
    const shown = Number.isFinite(durationSec) ? durationSec.toFixed(2) : String(durationSec);
    return `单段口播音频时长须在 ${range.min}–${range.max} 秒之间（当前 ${shown}s）。`;
  }
  return null;
}

export function describeAvatarOutcome(input: {
  degraded?: boolean;
  degradedReason?: string | null;
  fallback?: boolean;
  fallbackReason?: string | null;
  channelUsed?: string | null;
  clipsGenerated?: number;
}): { tone: 'success' | 'warning'; title: string; detail: string } {
  if (input.fallback || input.degraded) {
    const reason =
      input.fallbackReason?.trim() || input.degradedReason?.trim() || '上游生成失败';
    return {
      tone: 'warning',
      title: '已改用本机静帧，不是云端数字人成片',
      detail: `${reason}。画面是静态图配上口播，不会对口型。`,
    };
  }
  const n = input.clipsGenerated ?? 0;
  const channel = input.channelUsed || 'auto';
  return {
    tone: 'success',
    title: '数字人口播已生成',
    detail: `已生成 ${n} 段，通道：${channel}。可在步骤 4 预览与下载。`,
  };
}

export function hasLatinWords(text: string): boolean {
  return /[A-Za-z]{4,}/.test(text);
}

export function userFacingProviderMessage(input: {
  status?: number;
  code?: string;
  message?: string;
}): { message: string; technical?: string } {
  const raw = (input.message || '').trim();
  const code = (input.code || '').toLowerCase();
  const status = input.status;
  let message = '操作没有成功，请稍后重试。';
  if (
    code === 'insufficient_credit' ||
    status === 402 ||
    /insufficient[_\s-]?credit|requires \d+ credits/i.test(raw)
  ) {
    message = '账户余额或积分不足，请到服务商控制台充值后再试。';
  } else if (
    code === 'audio_processing_error' ||
    /audio_processing_error/i.test(raw)
  ) {
    message = '口播音频处理失败，请确认音频完整且时长符合要求后再试。';
  } else if (
    code === 'unauthorized' ||
    code === 'invalid_api_key' ||
    code === 'auth_required' ||
    status === 401
  ) {
    message = 'API Key 无效或已过期，请更新密钥后再试。';
  } else if (code === 'rate_limit_exceeded' || code === 'rate_limited' || status === 429) {
    message = '请求过于频繁，请稍后再试。';
  } else if (status !== undefined && status >= 500) {
    message = '上游服务暂时不可用，请稍后重试。';
  } else if (raw && /[\u4e00-\u9fff]/.test(raw)) {
    const stripped = raw
      .replace(/（[^）]*[A-Za-z][^）]*）/g, '')
      .replace(/\([^)]*[A-Za-z][^)]*\)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (stripped && /[\u4e00-\u9fff]/.test(stripped) && !hasLatinWords(stripped)) {
      message = stripped;
    }
  }
  const technical = raw && raw !== message ? raw : undefined;
  return { message, technical };
}

export function describeAvatarFallback(input: {
  status?: number;
  code?: string;
  message?: string;
}): string {
  const faced = userFacingProviderMessage(input);
  if (faced.message.startsWith('操作没有成功') || faced.message.startsWith('上游服务')) {
    return 'HeyGen 生成失败，已改用本机静帧视频';
  }
  return `${faced.message.replace(/。$/, '')}，已改用本机静帧视频`;
}

export function canRetryFailedAsset(status: string): boolean {
  return status === 'failed';
}
