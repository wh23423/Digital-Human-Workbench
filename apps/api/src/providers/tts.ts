import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BreezeCloudModelId, TimelineCaption } from '@dh/shared';
import { config } from '../config.js';
import { FFMPEG_BIN, probeMedia } from '../media.js';
import { resolveStoragePath } from '../storage.js';
import {
  type BreezeCloudWordTimestamp,
  getBreezeCloudConfig,
  hasEffectiveBreezeCloudKey,
  splitTextForBreezeCloud,
  synthesizeBreezeCloudSpeech,
} from './breeze-cloud.js';
import { getBreezeStatus, startBreezeServer } from './breeze-manager.js';

const execFileAsync = promisify(execFile);

const PAUSE_TAG_REGEX =
  /\[(?:停顿|pause)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(ms|s|秒)?\s*\]|\(pause\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(ms|s|秒)?\s*\)/gi;

const VOCAL_EVENT_PATTERN =
  /\[(?:笑|轻笑|大笑|叹气|咳嗽|清嗓子?|呼吸|停顿(?:\s*[:：]?\s*\d+(?:\.\d+)?\s*(?:ms|s|秒)?)?|pause(?:\s*[:：]?\s*\d+(?:\.\d+)?\s*(?:ms|s|秒)?)?)\]|\((?:laughs?|sighs?|coughs?|clears throat|gasps?|chuckles?|pause(?:\s*[:：]?\s*\d+(?:\.\d+)?\s*(?:ms|s|秒)?)?)\)/gi;

export type PacePreset = 'very-slow' | 'slow' | 'normal' | 'fast' | 'very-fast';

const PACE_INSTRUCTION_ZH: Record<PacePreset, string> = {
  'very-slow': '语速非常缓慢沉稳，吐字从容，句间留白充裕。',
  slow: '语速略慢，舒缓自然，吐字清晰从容。',
  normal: '',
  fast: '语速明快流畅，节奏紧凑有活力。',
  'very-fast': '语速较快，节奏干脆利落，毫不拖沓。',
};

const PACE_INSTRUCTION_EN: Record<PacePreset, string> = {
  'very-slow': 'Speak very slowly and deliberately with generous pauses.',
  slow: 'Speak at a calm, slightly slow and measured pace.',
  normal: '',
  fast: 'Speak at a brisk, lively, and energetic pace.',
  'very-fast': 'Speak quickly and crisply with tight pacing.',
};

export type TextSegment =
  | { type: 'speech'; text: string }
  | { type: 'pause'; durationMs: number };

export function stripVocalEventsForCaption(text: string): string {
  return text.replace(VOCAL_EVENT_PATTERN, '').replace(/\s{2,}/g, ' ').trim();
}

function parsePauseDurationMs(valueStr: string, unitRaw?: string): number {
  const num = Number(valueStr);
  if (!Number.isFinite(num) || num <= 0) return 500;
  const unit = (unitRaw || 's').toLowerCase();
  const ms = unit === 'ms' ? Math.round(num) : Math.round(num * 1000);
  return Math.max(100, Math.min(5000, ms));
}

function pushPauseSegment(segments: TextSegment[], durationMs: number): void {
  const clamped = Math.max(100, Math.min(5000, Math.round(durationMs)));
  const last = segments[segments.length - 1];
  if (last && last.type === 'pause') {
    last.durationMs = Math.min(5000, last.durationMs + clamped);
  } else {
    segments.push({ type: 'pause', durationMs: clamped });
  }
}

export function parseTextWithPauses(
  rawText: string,
  paragraphPauseMs = 0,
): TextSegment[] {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const paragraphs = normalized
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const segments: TextSegment[] = [];

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
    const para = paragraphs[pIdx];
    PAUSE_TAG_REGEX.lastIndex = 0;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = PAUSE_TAG_REGEX.exec(para)) !== null) {
      const before = para.slice(lastIndex, match.index).trim();
      if (before) {
        segments.push({ type: 'speech', text: before });
      }
      const valStr = match[1] ?? match[3] ?? '0.5';
      const unitStr = match[2] ?? match[4] ?? 's';
      pushPauseSegment(segments, parsePauseDurationMs(valStr, unitStr));
      lastIndex = match.index + match[0].length;
    }

    const tail = para.slice(lastIndex).trim();
    if (tail) {
      segments.push({ type: 'speech', text: tail });
    }

    if (pIdx < paragraphs.length - 1 && paragraphPauseMs >= 100) {
      pushPauseSegment(segments, paragraphPauseMs);
    }
  }

  return segments;
}

export function buildCaptionsFromText(
  text: string,
  durationMs: number,
  fps = 30,
  startOffsetMs = 0,
): TimelineCaption[] {
  const cleanText = stripVocalEventsForCaption(text);
  const startFrameBase = Math.max(0, Math.round((startOffsetMs / 1000) * fps));
  const totalFrames = Math.max(15, Math.round((durationMs / 1000) * fps));
  const rawSegments = cleanText
    .split(/(?<=[。！？；.!?\n])/)
    .map((s) => s.trim())
    .filter(Boolean);

  const segments = rawSegments.length > 0 ? rawSegments : [cleanText || '数字人演示'];
  const totalChars = segments.reduce((acc, s) => acc + Math.max(1, s.length), 0);

  const captions: TimelineCaption[] = [];
  let cursor = startFrameBase;
  const endLimit = startFrameBase + totalFrames;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isLast = i === segments.length - 1;
    const share = Math.max(1, seg.length) / totalChars;
    const segFrames = isLast
      ? endLimit - cursor
      : Math.max(12, Math.round(totalFrames * share));
    const endFrame = Math.min(endLimit, cursor + segFrames);
    if (endFrame > cursor) {
      captions.push({
        text: seg,
        startFrame: cursor,
        endFrame,
      });
      cursor = endFrame;
    }
  }

  return captions;
}

function buildEffectiveInstruction(
  instruction: string | undefined,
  pacePreset: PacePreset | undefined,
  text: string,
): string | undefined {
  const base = (instruction || '').trim();
  if (!pacePreset || pacePreset === 'normal') {
    return base || undefined;
  }
  const isZh = /[\u4e00-\u9fff]/.test(base || text);
  const paceHint = isZh ? PACE_INSTRUCTION_ZH[pacePreset] : PACE_INSTRUCTION_EN[pacePreset];
  if (!paceHint) return base || undefined;
  if (!base) return paceHint;
  return `${base}${isZh ? '' : ' '}${paceHint}`;
}

function buildAtempoFilter(speed: number): string {
  const clamped = Math.max(0.5, Math.min(2.0, speed));
  return `atempo=${clamped.toFixed(3)}`;
}

async function postProcessWav(
  inputPath: string,
  outputPath: string,
  options: { speed?: number; normalizeLoudness?: boolean },
): Promise<void> {
  const filters: string[] = [];
  const speed = options.speed ?? 1.0;
  if (Math.abs(speed - 1.0) >= 0.01) {
    filters.push(buildAtempoFilter(speed));
  }
  if (options.normalizeLoudness) {
    filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
  }
  if (filters.length === 0) {
    if (inputPath !== outputPath) {
      fs.copyFileSync(inputPath, outputPath);
    }
    return;
  }

  const tmpOut = `${outputPath}.pp.wav`;
  try {
    await execFileAsync(
      FFMPEG_BIN,
      [
        '-y',
        '-i',
        inputPath,
        '-af',
        filters.join(','),
        '-acodec',
        'pcm_s16le',
        '-ar',
        '44100',
        '-ac',
        '1',
        tmpOut,
      ],
      { timeout: 60_000 },
    );
    fs.renameSync(tmpOut, outputPath);
  } finally {
    if (fs.existsSync(tmpOut)) {
      fs.rmSync(tmpOut, { force: true });
    }
  }
}

function measureActiveSpeechRms(wavPath: string): number | null {
  try {
    const buf = fs.readFileSync(wavPath);
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;

    let offset = 12;
    let sampleRate = 24000;
    let channels = 1;
    let bitsPerSample = 16;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= buf.length) {
      const chunkId = buf.toString('ascii', offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;
      if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= buf.length) {
        channels = buf.readUInt16LE(bodyStart + 2) || 1;
        sampleRate = buf.readUInt32LE(bodyStart + 4) || 24000;
        bitsPerSample = buf.readUInt16LE(bodyStart + 14) || 16;
      } else if (chunkId === 'data') {
        dataOffset = bodyStart;
        dataSize = Math.min(chunkSize, buf.length - bodyStart);
        break;
      }
      offset = bodyStart + chunkSize + (chunkSize % 2);
    }

    if (dataOffset < 0 || bitsPerSample !== 16 || dataSize < 64) return null;

    const bytesPerFrame = 2 * channels;
    const totalFrames = Math.floor(dataSize / bytesPerFrame);
    const winFrames = Math.max(1, Math.round(sampleRate * 0.05));
    let activeSqSum = 0;
    let activeCount = 0;

    for (let f = 0; f + winFrames <= totalFrames; f += winFrames) {
      let winSq = 0;
      for (let k = 0; k < winFrames; k++) {
        const sample = buf.readInt16LE(dataOffset + (f + k) * bytesPerFrame) / 32768;
        winSq += sample * sample;
      }
      const winRms = Math.sqrt(winSq / winFrames);
      if (winRms > 0.015) {
        activeSqSum += winSq;
        activeCount += winFrames;
      }
    }

    if (activeCount === 0) return null;
    return Math.sqrt(activeSqSum / activeCount);
  } catch {
    return null;
  }
}

async function concatSegmentsWithSilence(
  timelinePieces: Array<
    | { type: 'speech'; filePath: string; gainDb?: number }
    | { type: 'pause'; durationMs: number }
  >,
  outputPath: string,
  normalizeLoudness = false,
): Promise<void> {
  const args: string[] = ['-y'];
  const filterParts: string[] = [];
  const concatLabels: string[] = [];

  for (let i = 0; i < timelinePieces.length; i++) {
    const piece = timelinePieces[i];
    if (piece.type === 'speech') {
      args.push('-i', piece.filePath);
      const chain: string[] = [
        'aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono',
      ];
      if (piece.gainDb && Math.abs(piece.gainDb) >= 0.25) {
        const clampedDb = Math.max(-9, Math.min(9, piece.gainDb));
        chain.push(`volume=${clampedDb.toFixed(2)}dB`);
        chain.push('alimiter=limit=0.95:attack=5:release=50');
      }
      // 12ms micro fade-in/out to prevent boundary clicks while keeping exact duration
      chain.push('afade=t=in:d=0.012');
      chain.push('areverse,afade=t=in:d=0.012,areverse');
      filterParts.push(`[${i}:a]${chain.join(',')}[a${i}]`);
    } else {
      const sec = (piece.durationMs / 1000).toFixed(3);
      args.push('-f', 'lavfi', '-t', sec, '-i', 'anullsrc=r=44100:cl=mono');
      filterParts.push(
        `[${i}:a]aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=mono[a${i}]`,
      );
    }
    concatLabels.push(`[a${i}]`);
  }

  const concatOut = normalizeLoudness ? '[cat]' : '[out]';
  filterParts.push(
    `${concatLabels.join('')}concat=n=${timelinePieces.length}:v=0:a=1${concatOut}`,
  );
  if (normalizeLoudness) {
    filterParts.push('[cat]loudnorm=I=-16:TP=-1.5:LRA=11[out]');
  }

  args.push(
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[out]',
    '-acodec',
    'pcm_s16le',
    '-ar',
    '44100',
    '-ac',
    '1',
    outputPath,
  );

  await execFileAsync(FFMPEG_BIN, args, { timeout: 90_000 });
}

async function synthesizeWithWindowsSapi(
  text: string,
  outputPath: string,
): Promise<boolean> {
  const tmpTextPath = path.join(
    config.tempDir,
    `sapi_${crypto.randomUUID().slice(0, 12)}.txt`,
  );
  try {
    const clean = stripVocalEventsForCaption(text);
    fs.writeFileSync(tmpTextPath, clean, 'utf8');
    // Static script: user text is never interpolated into PowerShell source (prevents curly-quote injection)
    const psScript = [
      'Add-Type -AssemblyName System.Speech',
      '$text = [System.IO.File]::ReadAllText($env:DHW_SAPI_TEXT_FILE, [System.Text.Encoding]::UTF8)',
      '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      'try {',
      '  $synth.SetOutputToWaveFile($env:DHW_SAPI_OUT_FILE)',
      '  $synth.Speak($text)',
      '} finally {',
      '  $synth.Dispose()',
      '}',
    ].join('\n');
    await execFileAsync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        timeout: 60_000,
        env: {
          ...process.env,
          DHW_SAPI_TEXT_FILE: tmpTextPath,
          DHW_SAPI_OUT_FILE: outputPath,
        },
      },
    );
    return fs.existsSync(outputPath) && fs.statSync(outputPath).size > 1024;
  } catch {
    return false;
  } finally {
    try {
      if (fs.existsSync(tmpTextPath)) fs.rmSync(tmpTextPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
}

async function synthesizeFallbackWav(
  text: string,
  outputPath: string,
): Promise<void> {
  const estSec = Math.max(4, Math.min(60, Math.ceil(text.length / 4)));
  await execFileAsync(FFMPEG_BIN, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=220:duration=${estSec}`,
    '-af',
    'volume=0.05',
    '-acodec',
    'pcm_s16le',
    '-ar',
    '44100',
    '-ac',
    '1',
    outputPath,
  ]);
}

function buildCaptionsFromWordTimestamps(
  words: BreezeCloudWordTimestamp[],
  durationMs: number,
  fps = 30,
  startOffsetMs = 0,
): TimelineCaption[] {
  if (!words.length) return [];
  const startBaseSec = startOffsetMs / 1000;
  const maxFrame = Math.max(15, Math.round(((startOffsetMs + durationMs) / 1000) * fps));

  const captions: TimelineCaption[] = [];
  let bufText = '';
  let phraseStartSec = words[0].start;
  let phraseEndSec = words[0].end;

  const flush = () => {
    const clean = stripVocalEventsForCaption(bufText);
    if (!clean) {
      bufText = '';
      return;
    }
    const startFrame = Math.max(0, Math.round((startBaseSec + phraseStartSec) * fps));
    const rawEndFrame = Math.round((startBaseSec + Math.max(phraseEndSec, phraseStartSec + 0.25)) * fps);
    const endFrame = Math.min(maxFrame, Math.max(startFrame + 6, rawEndFrame));
    if (endFrame > startFrame) {
      captions.push({ text: clean, startFrame, endFrame });
    }
    bufText = '';
  };

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const token = w.word;
    if (!bufText) {
      phraseStartSec = w.start;
    }
    const needsSpace =
      bufText.length > 0 &&
      /[A-Za-z0-9]$/.test(bufText) &&
      /^[A-Za-z0-9]/.test(token);
    bufText += needsSpace ? ` ${token}` : token;
    phraseEndSec = Math.max(phraseEndSec, w.end);

    const endsSentence = /[。！？；.!?\n]$/.test(token.trim());
    const longEnough = bufText.length >= 22;
    if (endsSentence || longEnough) {
      flush();
    }
  }
  flush();
  return captions;
}

async function synthesizeWithBreezeApi(
  params: NarrationSynthParams,
  textToSynth: string,
  effectiveInstruction: string | undefined,
  outputPath: string,
): Promise<{
  ok: boolean;
  wordTimestamps?: BreezeCloudWordTimestamp[];
  modelId: BreezeCloudModelId;
}> {
  const cloudCfg = getBreezeCloudConfig();
  const voiceId = (params.cloudVoiceId || params.voice || cloudCfg.defaultVoiceId || '').trim();
  const modelId: BreezeCloudModelId = params.cloudModelId || cloudCfg.defaultModel || 'breeze-tts-2';
  const res = await synthesizeBreezeCloudSpeech({
    voiceId,
    text: textToSynth,
    modelId,
    languageCode: params.languageCode,
    instructions: effectiveInstruction,
    guidanceScale: params.cfgScale,
    speed: params.speed,
    volume: params.volume,
    useSpeakerBoost: params.useSpeakerBoost,
    withTimestamps: params.withTimestamps !== false,
  });

  if (res.audioBuffer.length < 128) {
    throw new Error('Breeze 云端返回的音频为空或过短');
  }

  // Breeze returns 24kHz WAV (wav_24000) or MP3; normalize to PCM16 WAV when non-WAV
  const isRiffWav =
    res.audioBuffer.length >= 12 &&
    res.audioBuffer.toString('ascii', 0, 4) === 'RIFF';
  if (isRiffWav) {
    fs.writeFileSync(outputPath, res.audioBuffer);
  } else {
    const tmpRaw = `${outputPath}.cloud.tmp`;
    try {
      fs.writeFileSync(tmpRaw, res.audioBuffer);
      await execFileAsync(
        FFMPEG_BIN,
        ['-y', '-i', tmpRaw, '-acodec', 'pcm_s16le', '-ar', '24000', '-ac', '1', outputPath],
        { timeout: 60_000 },
      );
    } finally {
      if (fs.existsSync(tmpRaw)) fs.rmSync(tmpRaw, { force: true });
    }
  }

  return {
    ok: fs.existsSync(outputPath) && fs.statSync(outputPath).size > 256,
    wordTimestamps: res.wordTimestamps,
    modelId,
  };
}

export type NarrationStage =
  | 'init'
  | 'loading_model'
  | 'synthesizing'
  | 'probing'
  | 'aligning'
  | 'completed';

export interface NarrationSynthParams {
  projectId: string;
  text: string;
  voice?: string;
  cloudVoiceId?: string;
  cloudModelId?: BreezeCloudModelId;
  languageCode?: string;
  volume?: number;
  useSpeakerBoost?: boolean;
  withTimestamps?: boolean;
  engine?: 'breeze-local' | 'breeze-api' | 'edge-tts' | 'windows-sapi';
  mode?: 'design' | 'clone' | 'direction';
  instruction?: string;
  refAudioPath?: string;
  refText?: string;
  cfgScale?: number;
  temperature?: number;
  depthTemperature?: number;
  topK?: number;
  topP?: number;
  repetitionPenalty?: number;
  doSample?: boolean;
  maxNewTokens?: number;
  seed?: number;
  speed?: number;
  pacePreset?: PacePreset;
  paragraphPauseMs?: number;
  normalizeLoudness?: boolean;
  onProgress?: (stage: NarrationStage, progress: number, detail: string) => void;
}

async function synthesizeWithEdgeTts(
  text: string,
  voice: string,
  outputPath: string,
  speed = 1.0,
): Promise<boolean> {
  const clean = stripVocalEventsForCaption(text);
  if (!clean) return false;

  const tmpMp3 = `${outputPath}.edge.mp3`;
  const pyExe = fs.existsSync(config.breezePython) ? config.breezePython : 'python';
  const ratePct = Math.round((Math.max(0.5, Math.min(2.0, speed)) - 1.0) * 100);
  const rateFlag = `${ratePct >= 0 ? '+' : ''}${ratePct}%`;

  try {
    await execFileAsync(
      pyExe,
      [
        '-m',
        'edge_tts',
        '--voice',
        voice || 'zh-CN-XiaoxiaoNeural',
        '--rate',
        rateFlag,
        '--text',
        clean,
        '--write-media',
        tmpMp3,
      ],
      { timeout: 60_000 },
    );

    if (!fs.existsSync(tmpMp3) || fs.statSync(tmpMp3).size < 256) {
      return false;
    }

    await execFileAsync(FFMPEG_BIN, [
      '-y',
      '-i',
      tmpMp3,
      '-acodec',
      'pcm_s16le',
      '-ar',
      '44100',
      '-ac',
      '1',
      outputPath,
    ]);

    return fs.existsSync(outputPath) && fs.statSync(outputPath).size > 1024;
  } catch {
    return false;
  } finally {
    if (fs.existsSync(tmpMp3)) {
      fs.rmSync(tmpMp3, { force: true });
    }
  }
}

async function synthesizeWithLocalBreeze(
  params: NarrationSynthParams,
  textToSynth: string,
  effectiveInstruction: string | undefined,
  outputPath: string,
  skipServerCheck = false,
): Promise<{ ok: boolean; inferenceMs?: number }> {
  if (!skipServerCheck) {
    params.onProgress?.('init', 10, 'VERIFY_CUDA_DAEMON :: Checking Breeze TTS 2 GPU runtime');
    const status = await getBreezeStatus();
    if (!status.installed) return { ok: false };
    if (!status.running || !status.modelLoaded) {
      params.onProgress?.(
        'loading_model',
        22,
        'LOAD_WEIGHTS_VRAM :: Mounting Breeze-TTS-2 tensors to RTX GPU',
      );
      await startBreezeServer(true);
    }
  }

  const resp = await fetch(`${config.breezeLocalUrl}/v1/synthesize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: textToSynth,
      mode: params.mode || 'design',
      instruction: effectiveInstruction,
      refAudioPath: params.refAudioPath,
      refText: params.refText,
      cfgScale: params.cfgScale ?? 4.0,
      temperature: params.temperature ?? 0.9,
      depthTemperature: params.depthTemperature ?? 0.9,
      topK: params.topK ?? 50,
      topP: params.topP ?? 1.0,
      repetitionPenalty: params.repetitionPenalty ?? 1.1,
      doSample: params.doSample ?? true,
      maxNewTokens: params.maxNewTokens ?? 1500,
      seed: params.seed ?? 42,
    }),
    signal: AbortSignal.timeout(180_000),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Local Breeze TTS 2 failed (${resp.status}): ${errText}`);
  }

  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(outputPath, buf);
  const infMs = Number(resp.headers.get('X-Inference-Ms') || 0) || undefined;
  return { ok: buf.length > 512, inferenceMs: infMs };
}

function resolvePreferredTtsEngine(
  requested?: NarrationSynthParams['engine'],
): NonNullable<NarrationSynthParams['engine']> {
  if (requested) return requested;
  if (hasEffectiveBreezeCloudKey()) return 'breeze-api';
  return 'breeze-local';
}

async function synthesizeSingleChunk(
  params: NarrationSynthParams,
  chunkText: string,
  effectiveInstruction: string | undefined,
  outputPath: string,
  skipBreezeCheck: boolean,
): Promise<{
  provider: string;
  inferenceMs: number;
  appliedNativeSpeed: boolean;
  wordTimestamps?: BreezeCloudWordTimestamp[];
}> {
  const preferredEngine = resolvePreferredTtsEngine(params.engine);
  const explicitEngine = Boolean(params.engine);
  const speed = params.speed ?? 1.0;
  const t0 = Date.now();

  if (preferredEngine === 'breeze-local') {
    const localRes = await synthesizeWithLocalBreeze(
      params,
      chunkText,
      effectiveInstruction,
      outputPath,
      skipBreezeCheck,
    );
    if (localRes.ok) {
      return {
        provider: `breeze-tts-2-local (${params.mode || 'design'})`,
        inferenceMs: localRes.inferenceMs ?? Date.now() - t0,
        appliedNativeSpeed: false,
      };
    }
    if (explicitEngine) {
      throw new Error(
        '本机 Breeze TTS 2 服务未就绪或合成失败，请先部署/启动本机 GPU 引擎，或切换为 Breeze 云端 / Edge-TTS 引擎',
      );
    }
  } else if (preferredEngine === 'breeze-api') {
    const cloudRes = await synthesizeWithBreezeApi(
      params,
      chunkText,
      effectiveInstruction,
      outputPath,
    );
    return {
      provider: `breeze-cloud (${cloudRes.modelId})`,
      inferenceMs: Date.now() - t0,
      appliedNativeSpeed: true,
      wordTimestamps: cloudRes.wordTimestamps,
    };
  } else if (preferredEngine === 'edge-tts') {
    const edgeVoice = params.voice || 'zh-CN-XiaoxiaoNeural';
    if (await synthesizeWithEdgeTts(chunkText, edgeVoice, outputPath, speed)) {
      return {
        provider: `edge-tts (${edgeVoice})`,
        inferenceMs: Date.now() - t0,
        appliedNativeSpeed: true,
      };
    }
    if (explicitEngine) {
      throw new Error('Edge-TTS 语音合成失败，请检查网络连接或切换其他语音引擎');
    }
  }

  const edgeVoice = params.voice || 'zh-CN-XiaoxiaoNeural';
  if (await synthesizeWithEdgeTts(chunkText, edgeVoice, outputPath, speed)) {
    return {
      provider: `edge-tts (${edgeVoice})`,
      inferenceMs: Date.now() - t0,
      appliedNativeSpeed: true,
    };
  }
  if (await synthesizeWithWindowsSapi(chunkText, outputPath)) {
    return {
      provider: 'windows-sapi',
      inferenceMs: Date.now() - t0,
      appliedNativeSpeed: false,
    };
  }
  throw new Error(
    '所有语音合成引擎均不可用（本机引擎未启动、Edge-TTS 网络不可达且系统语音不可用），请配置 Breeze 云端 API Key 或上传录音文件',
  );
}

export async function generateNarrationAudio(
  params: NarrationSynthParams,
): Promise<{
  storageKey: string;
  provider: string;
  inferenceMs?: number;
  probe: Awaited<ReturnType<typeof probeMedia>>;
  captions: TimelineCaption[];
}> {
  const fileId = `nar_${crypto.randomUUID().slice(0, 12)}`;
  const storageKey = `projects/${params.projectId}/narrations/${fileId}.wav`;
  const absPath = resolveStoragePath(storageKey);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });

  const preferredEngine = resolvePreferredTtsEngine(params.engine);
  const speed = Math.max(0.75, Math.min(1.5, params.speed ?? 1.0));
  const paragraphPauseMs = Math.max(0, Math.min(5000, params.paragraphPauseMs ?? 250));
  const normalizeLoudness = Boolean(params.normalizeLoudness);
  const effectiveInstruction = buildEffectiveInstruction(
    params.instruction,
    params.pacePreset,
    params.text,
  );

  const rawSegments = parseTextWithPauses(params.text, paragraphPauseMs);
  // For Breeze Cloud API, enforce safe <=950-char chunks so long scripts never hit the 1000-char upstream limit
  const segments: TextSegment[] =
    preferredEngine === 'breeze-api'
      ? rawSegments.flatMap<TextSegment>((seg) =>
          seg.type === 'speech'
            ? splitTextForBreezeCloud(seg.text, 950).map<TextSegment>((part) => ({
                type: 'speech',
                text: part,
              }))
            : [seg],
        )
      : rawSegments;
  const speechSegments = segments.filter((s) => s.type === 'speech');
  const hasPauses = segments.some((s) => s.type === 'pause');

  params.onProgress?.(
    'init',
    8,
    `BOOT_PIPELINE :: engine=${preferredEngine} speed=${speed.toFixed(2)}x segs=${speechSegments.length}${hasPauses ? ' (+pauses)' : ''}`,
  );

  // Fast single-segment path (no inline/paragraph pauses)
  if (!hasPauses && speechSegments.length <= 1) {
    const singleText = speechSegments[0]?.text ?? params.text;
    params.onProgress?.(
      'synthesizing',
      42,
      preferredEngine === 'breeze-api'
        ? `BREEZE_CLOUD_API :: model=${params.cloudModelId || 'breeze-tts-2'} voice=${params.cloudVoiceId || params.voice || 'default'} guidance=${(params.cfgScale ?? 1.0).toFixed(1)} speed=${speed.toFixed(2)}x`
        : `CUDA_INFER_STREAM :: mode=${params.mode || 'design'} cfg=${(params.cfgScale ?? 4.0).toFixed(1)} temp=${(params.temperature ?? 0.9).toFixed(2)} speed=${speed.toFixed(2)}x`,
    );

    const res = await synthesizeSingleChunk(
      params,
      singleText,
      effectiveInstruction,
      absPath,
      false,
    );

    const needsSpeedPost = !res.appliedNativeSpeed && Math.abs(speed - 1.0) >= 0.01;
    if (needsSpeedPost || normalizeLoudness) {
      params.onProgress?.(
        'probing',
        84,
        `FFMPEG_DSP :: ${needsSpeedPost ? `atempo=${speed.toFixed(2)}x` : ''}${normalizeLoudness ? ' loudnorm=-16LUFS' : ''}`,
      );
      await postProcessWav(absPath, absPath, {
        speed: needsSpeedPost ? speed : 1.0,
        normalizeLoudness,
      });
    }

    params.onProgress?.('probing', 90, 'FFPROBE_DECODE :: Analyzing PCM16 WAV waveform & duration');
    const probe = await probeMedia(absPath);
    const durationMs = probe.durationMs ?? 5000;
    params.onProgress?.(
      'aligning',
      95,
      `ALIGN_TIMECODE :: Building 30fps caption frames (${(durationMs / 1000).toFixed(2)}s)`,
    );
    const tsCaps = res.wordTimestamps?.length
      ? buildCaptionsFromWordTimestamps(res.wordTimestamps, durationMs, 30, 0)
      : [];
    const captions = tsCaps.length > 0 ? tsCaps : buildCaptionsFromText(singleText, durationMs, 30);
    params.onProgress?.('completed', 100, `SYNTH_COMMITTED :: provider=${res.provider}`);

    return {
      storageKey,
      provider: res.provider,
      inferenceMs: res.inferenceMs,
      probe,
      captions,
    };
  }

  // Multi-segment synthesis with self-anchored voice chaining, loudness matching,
  // exact FFmpeg silence injection & frame-accurate captions
  const tempFiles: string[] = [];
  const timelinePieces: Array<
    | {
        type: 'speech';
        filePath: string;
        text: string;
        durationMs: number;
        gainDb?: number;
        wordTimestamps?: BreezeCloudWordTimestamp[];
      }
    | { type: 'pause'; durationMs: number }
  > = [];

  let provider = 'local-fallback';
  let totalInferenceMs = 0;
  let speechIndex = 0;

  // For Breeze Local in 'design' mode (no user reference audio), anchor segments 2..N
  // to segment 1's raw synthesized audio via ref_clone_tata so timbre, pitch, and
  // prosody stay consistent across pauses instead of cold-sampling a new voice per segment.
  const shouldSelfAnchor =
    preferredEngine === 'breeze-local' &&
    (params.mode || 'design') === 'design' &&
    !params.refAudioPath;
  let anchorAudioPath: string | undefined;
  let anchorText: string | undefined;
  let anchorDurationMs = 0;
  let referenceActiveRms: number | null = null;

  try {
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.type === 'pause') {
        timelinePieces.push({ type: 'pause', durationMs: seg.durationMs });
        continue;
      }

      speechIndex += 1;
      const useSelfAnchor = Boolean(shouldSelfAnchor && anchorAudioPath && anchorText);
      const chunkParams: NarrationSynthParams = useSelfAnchor
        ? {
            ...params,
            mode: 'clone',
            refAudioPath: anchorAudioPath,
            refText: anchorText,
            cfgScale: 1.0,
            // Slightly tighten continuation temperature to prevent prosody drift
            temperature: Math.min(params.temperature ?? 0.9, 0.75),
            depthTemperature: Math.min(params.depthTemperature ?? 0.9, 0.8),
          }
        : params;
      const chunkInstruction = useSelfAnchor ? undefined : effectiveInstruction;

      const pct = Math.round(28 + ((speechIndex - 1) / Math.max(1, speechSegments.length)) * 52);
      params.onProgress?.(
        'synthesizing',
        pct,
        `SEG [${speechIndex}/${speechSegments.length}]${useSelfAnchor ? ' (ANCHORED)' : ''} :: speed=${speed.toFixed(2)}x cfg=${(chunkParams.cfgScale ?? 4.0).toFixed(1)} temp=${(chunkParams.temperature ?? 0.9).toFixed(2)}`,
      );

      const segFile = `${absPath}.seg_${speechIndex}.wav`;
      tempFiles.push(segFile);

      const res = await synthesizeSingleChunk(
        chunkParams,
        seg.text,
        chunkInstruction,
        segFile,
        speechIndex > 1,
      );
      if (speechIndex === 1) {
        provider = res.provider;
      }
      totalInferenceMs += res.inferenceMs;

      // Capture raw un-stretched segment as acoustic anchor before speed post-processing
      if (shouldSelfAnchor && res.provider.startsWith('breeze-tts-2-local')) {
        const rawProbe = await probeMedia(segFile);
        const rawDurMs = rawProbe.durationMs ?? 0;
        const shouldAdoptAnchor =
          !anchorAudioPath || (anchorDurationMs < 1500 && rawDurMs >= 1800 && rawDurMs <= 12000);
        if (shouldAdoptAnchor && rawDurMs >= 400) {
          const anchorFile = `${absPath}.anchor_${speechIndex}.wav`;
          fs.copyFileSync(segFile, anchorFile);
          tempFiles.push(anchorFile);
          anchorAudioPath = anchorFile;
          anchorText = seg.text;
          anchorDurationMs = rawDurMs;
        }
      }

      // Apply pitch-preserving speed per speech segment BEFORE silence concat so pause durations stay exact
      if (!res.appliedNativeSpeed && Math.abs(speed - 1.0) >= 0.01) {
        await postProcessWav(segFile, segFile, { speed, normalizeLoudness: false });
      }

      // Measure active-speech RMS so segments 2..N match segment 1's loudness smoothly
      const segRms = measureActiveSpeechRms(segFile);
      let gainDb = 0;
      if (segRms && segRms > 0.005) {
        if (referenceActiveRms === null) {
          referenceActiveRms = segRms;
        } else {
          gainDb = 20 * Math.log10(referenceActiveRms / segRms);
        }
      }

      const segProbe = await probeMedia(segFile);
      timelinePieces.push({
        type: 'speech',
        filePath: segFile,
        text: seg.text,
        durationMs: segProbe.durationMs ?? 1500,
        gainDb,
        wordTimestamps: res.wordTimestamps,
      });
    }

    params.onProgress?.(
      'probing',
      84,
      `FFMPEG_CONCAT :: Stitching ${timelinePieces.length} audio/pause segments${normalizeLoudness ? ' + loudnorm' : ''}`,
    );
    await concatSegmentsWithSilence(
      timelinePieces.map((p) =>
        p.type === 'speech'
          ? { type: 'speech', filePath: p.filePath, gainDb: p.gainDb }
          : { type: 'pause', durationMs: p.durationMs },
      ),
      absPath,
      normalizeLoudness,
    );

    const probe = await probeMedia(absPath);
    const totalDurationMs = probe.durationMs ?? 5000;

    params.onProgress?.(
      'aligning',
      95,
      `ALIGN_TIMECODE :: Mapping ${speechSegments.length} segments across ${(totalDurationMs / 1000).toFixed(2)}s`,
    );

    const maxFrames = Math.max(60, Math.round((totalDurationMs / 1000) * 30));
    const captions: TimelineCaption[] = [];
    let offsetMs = 0;
    for (const piece of timelinePieces) {
      if (piece.type === 'pause') {
        offsetMs += piece.durationMs;
      } else {
        const tsCaps = piece.wordTimestamps?.length
          ? buildCaptionsFromWordTimestamps(piece.wordTimestamps, piece.durationMs, 30, offsetMs)
          : [];
        const segCaps =
          tsCaps.length > 0
            ? tsCaps
            : buildCaptionsFromText(piece.text, piece.durationMs, 30, offsetMs);
        for (const cap of segCaps) {
          const clampedStart = Math.min(cap.startFrame, maxFrames - 1);
          const clampedEnd = Math.min(cap.endFrame, maxFrames);
          if (clampedEnd > clampedStart) {
            captions.push({
              text: cap.text,
              startFrame: clampedStart,
              endFrame: clampedEnd,
            });
          }
        }
        offsetMs += piece.durationMs;
      }
    }

    params.onProgress?.('completed', 100, `SYNTH_COMMITTED :: provider=${provider}`);

    return {
      storageKey,
      provider,
      inferenceMs: totalInferenceMs,
      probe,
      captions,
    };
  } finally {
    for (const f of tempFiles) {
      if (fs.existsSync(f)) {
        fs.rmSync(f, { force: true });
      }
    }
  }
}
