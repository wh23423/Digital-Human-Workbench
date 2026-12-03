import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface VerifiedOutput {
  width: number;
  height: number;
  durationMs: number;
  videoCodec: string;
  audioCodec: string | null;
  sizeBytes: number;
}

export async function verifyRenderedMp4(filePath: string): Promise<VerifiedOutput> {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Rendered file not found: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) {
    throw new Error('Rendered MP4 is empty');
  }

  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      duration?: string;
    }>;
  };

  const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
  const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');

  if (!videoStream || !videoStream.width || !videoStream.height) {
    throw new Error('Rendered MP4 missing video stream');
  }

  const durationSec = Number(
    parsed.format?.duration || videoStream.duration || 0,
  );
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error('Rendered MP4 has invalid duration');
  }

  return {
    width: videoStream.width,
    height: videoStream.height,
    durationMs: Math.round(durationSec * 1000),
    videoCodec: videoStream.codec_name || 'unknown',
    audioCodec: audioStream?.codec_name ?? null,
    sizeBytes: stat.size,
  };
}
