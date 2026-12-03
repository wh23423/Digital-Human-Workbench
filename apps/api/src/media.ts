import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { classifyProbedMedia, type MediaFamily } from '@dh/shared';
import { config } from './config.js';

const execFileAsync = promisify(execFile);

function resolveMediaBinary(tool: 'ffmpeg' | 'ffprobe'): string {
  if (process.env.DHW_DISABLE_MEDIA_TOOLS === '1') {
    return path.join(os.tmpdir(), 'dhw-missing-media-tools', tool);
  }
  const exeName = process.platform === 'win32' ? `${tool}.exe` : tool;
  const envKey = tool === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
  const envVal = process.env[envKey]?.trim();
  const candidates = [
    envVal || '',
    path.join(config.repoRoot, 'runtime-ffmpeg', exeName),
    path.join(config.runtimeRoot, 'ffmpeg', exeName),
    path.join(os.homedir(), '.local', 'bin', exeName),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const binDir = path.dirname(candidate);
      const sep = process.platform === 'win32' ? ';' : ':';
      const curPath = process.env.PATH || '';
      if (!curPath.toLowerCase().includes(binDir.toLowerCase())) {
        process.env.PATH = curPath ? `${binDir}${sep}${curPath}` : binDir;
      }
      return candidate;
    }
  }
  return tool;
}

export const FFMPEG_BIN = resolveMediaBinary('ffmpeg');
export const FFPROBE_BIN = resolveMediaBinary('ffprobe');

let mediaToolchainCache: boolean | null = null;

export function isMediaToolchainAvailable(): boolean {
  if (process.env.DHW_DISABLE_MEDIA_TOOLS === '1') return false;
  if (mediaToolchainCache !== null) return mediaToolchainCache;
  const ffmpeg = resolveMediaBinary('ffmpeg');
  const ffprobe = resolveMediaBinary('ffprobe');
  const probe = (bin: string) => {
    if (bin.includes(path.sep) && !fs.existsSync(bin)) return false;
    const result = spawnSync(bin, ['-version'], { timeout: 4000, windowsHide: true });
    return result.status === 0;
  };
  mediaToolchainCache = probe(ffmpeg) && probe(ffprobe);
  return mediaToolchainCache;
}

export function isMissingMediaToolError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || /ENOENT|未找到 ffprobe|未找到 ffmpeg/i.test(msg);
}

export interface MediaProbeResult {
  width: number | null;
  height: number | null;
  durationMs: number | null;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  sizeBytes: number;
  sha256: string;
  mediaFamily: MediaFamily;
}

export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function parseFrameRate(rateStr?: string): number | null {
  if (!rateStr || rateStr === '0/0') return null;
  const parts = rateStr.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (den > 0 && Number.isFinite(num / den)) {
      return Math.round((num / den) * 100) / 100;
    }
  }
  const n = Number(rateStr);
  return Number.isFinite(n) ? n : null;
}

export async function probeMedia(filePath: string): Promise<MediaProbeResult> {
  const stat = fs.statSync(filePath);
  const sha256 = await computeFileSha256(filePath);

  let stdout: string;
  const ffprobeBin = resolveMediaBinary('ffprobe');
  try {
    ({ stdout } = await execFileAsync(ffprobeBin, [
      '-v',
      'quiet',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      filePath,
    ]));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error(
        `未找到 ffprobe 可执行文件（已检查内置目录 runtime-ffmpeg 与系统 PATH）。请使用最新完整便携包或安装 FFmpeg。`,
      );
    }
    throw err;
  }

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      duration?: string;
    }>;
  };

  const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
  const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');

  const ext = path.extname(filePath).toLowerCase();
  const staticImageExts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
  const staticImageCodecs = new Set(['png', 'mjpeg', 'webp', 'bmp']);
  const isStaticImage =
    !audioStream &&
    (staticImageExts.has(ext) ||
      (videoStream?.codec_name ? staticImageCodecs.has(videoStream.codec_name.toLowerCase()) : false));

  const durationSecStr =
    parsed.format?.duration || videoStream?.duration || audioStream?.duration;
  const durationMs = isStaticImage
    ? null
    : durationSecStr
      ? Math.round(Number(durationSecStr) * 1000)
      : null;

  return {
    width: videoStream?.width ?? null,
    height: videoStream?.height ?? null,
    durationMs: durationMs !== null && Number.isFinite(durationMs) ? durationMs : null,
    fps: isStaticImage ? null : parseFrameRate(videoStream?.r_frame_rate),
    videoCodec: videoStream?.codec_name ?? null,
    audioCodec: audioStream?.codec_name ?? null,
    sizeBytes: stat.size,
    sha256,
    mediaFamily: classifyProbedMedia({
      isStaticImage,
      hasVideo: Boolean(videoStream) && !isStaticImage,
      hasAudio: Boolean(audioStream),
    }),
  };
}

export async function sliceAudio(
  inputPath: string,
  outputPath: string,
  startSec: number,
  durationSec: number,
  tailPadSec = 0.4,
): Promise<void> {
  // Clamp tail silence pad so we never push a <=60s clip over HeyGen's 60s limit
  const safePad =
    tailPadSec > 0 && durationSec < 60
      ? Math.min(tailPadSec, Math.max(0, 59.9 - durationSec))
      : 0;
  const args = [
    '-y',
    '-ss',
    startSec.toFixed(3),
    '-t',
    durationSec.toFixed(3),
    '-i',
    inputPath,
  ];
  if (safePad > 0.02) {
    args.push('-af', `apad=pad_dur=${safePad.toFixed(3)}`);
  }
  args.push(
    '-acodec',
    'pcm_s16le',
    '-ar',
    '44100',
    '-ac',
    '1',
    outputPath,
  );
  await execFileAsync(FFMPEG_BIN, args);
}

export async function normalizeAvatarVideo(
  filePath: string,
  targetFps = 30,
): Promise<void> {
  let probe: Awaited<ReturnType<typeof probeMedia>>;
  try {
    probe = await probeMedia(filePath);
  } catch {
    return;
  }
  if (!probe.videoCodec || !probe.durationMs || probe.durationMs < 300) {
    return;
  }

  const durSec = probe.durationMs / 1000;
  const fadeDur = Math.min(0.15, Math.max(0.05, durSec * 0.05));
  const fadeStart = Math.max(0, durSec - fadeDur);
  const tmpPath = `${filePath}.norm.mp4`;

  try {
    const args = [
      '-y',
      '-i',
      filePath,
      '-r',
      String(targetFps),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
    ];
    if (probe.audioCodec) {
      args.push(
        '-af',
        `afade=t=out:st=${fadeStart.toFixed(3)}:d=${fadeDur.toFixed(3)}`,
        '-c:a',
        'aac',
        '-b:a',
        '128k',
      );
    } else {
      args.push('-an');
    }
    args.push(tmpPath);
    await execFileAsync(FFMPEG_BIN, args);
    if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
      fs.renameSync(tmpPath, filePath);
    }
  } catch {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

export async function generateLocalAvatarClip(options: {
  portraitPath: string;
  isVideoPortrait: boolean;
  durationMs: number;
  outputPath: string;
}): Promise<void> {
  const durationSec = Math.max(0.5, options.durationMs / 1000);
  const totalFrames = Math.max(15, Math.ceil(durationSec * 30));

  if (options.isVideoPortrait) {
    await execFileAsync(FFMPEG_BIN, [
      '-y',
      '-stream_loop',
      '-1',
      '-i',
      options.portraitPath,
      '-t',
      durationSec.toFixed(3),
      '-vf',
      'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,format=yuv420p',
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      options.outputPath,
    ]);
    return;
  }

  // Image portrait -> subtle zoom/breathing motion 1080x1920 30fps silent H.264 MP4
  await execFileAsync(FFMPEG_BIN, [
    '-y',
    '-loop',
    '1',
    '-i',
    options.portraitPath,
    '-t',
    durationSec.toFixed(3),
    '-vf',
    `scale=1200:2133:force_original_aspect_ratio=increase,crop=1200:2133,zoompan=z='1+0.04*sin(on/${totalFrames}*PI)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30,format=yuv420p`,
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-pix_fmt',
    'yuv420p',
    options.outputPath,
  ]);
}
