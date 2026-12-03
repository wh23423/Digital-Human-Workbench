import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../');

function resolveFfprobeBin(): string {
  const exeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  const candidates = [
    process.env.FFPROBE_PATH?.trim() || '',
    path.join(repoRoot, 'runtime-ffmpeg', exeName),
    path.join(os.homedir(), '.local', 'bin', exeName),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'ffprobe';
}

const FFPROBE_BIN = resolveFfprobeBin();

export interface VerifiedOutput {
  width: number;
  height: number;
  durationMs: number;
  videoCodec: string;
  audioCodec: string | null;
  sizeBytes: number;
  sha256: string;
}

export async function verifyRenderedMp4(filePath: string): Promise<VerifiedOutput> {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Rendered file not found: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) {
    throw new Error('Rendered MP4 is empty');
  }

  const { stdout } = await execFileAsync(FFPROBE_BIN, [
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

  const sha256 = await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });

  return {
    width: videoStream.width,
    height: videoStream.height,
    durationMs: Math.round(durationSec * 1000),
    videoCodec: videoStream.codec_name || 'unknown',
    audioCodec: audioStream?.codec_name ?? null,
    sizeBytes: stat.size,
    sha256,
  };
}
