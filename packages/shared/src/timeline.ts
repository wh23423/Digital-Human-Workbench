import { z } from 'zod';
import type { AssetRecord } from './types.js';

export const CanvasSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().int().positive(),
});

export const NarrationTrackSchema = z.object({
  assetId: z.string().min(1),
  startFrame: z.number().int().min(0).default(0),
});

export const ClipSchema = z
  .object({
    assetId: z.string().min(1),
    kind: z.enum(['avatar', 'broll', 'image']),
    startFrame: z.number().int().min(0),
    endFrame: z.number().int().positive(),
    sourceStartFrame: z.number().int().min(0).default(0),
    muted: z.boolean().optional(),
  })
  .refine((c) => c.endFrame > c.startFrame, {
    message: 'clip.endFrame must be greater than clip.startFrame',
  });

export const CaptionSchema = z
  .object({
    text: z.string().min(1),
    startFrame: z.number().int().min(0),
    endFrame: z.number().int().positive(),
  })
  .refine((c) => c.endFrame > c.startFrame, {
    message: 'caption.endFrame must be greater than caption.startFrame',
  });

export const MusicTrackSchema = z.object({
  assetId: z.string().min(1),
  startFrame: z.number().int().min(0).default(0),
  volume: z.number().min(0).max(1).default(0.1),
});

export const MAX_TIMELINE_FRAMES = 30 * 60 * 60; // 1 hour @ 30fps

export const TimelineSchema = z.object({
  schemaVersion: z.literal(1),
  templateId: z.literal('vertical-explainer'),
  templateVersion: z.string().min(1).default('1.0.0'),
  canvas: CanvasSchema,
  durationInFrames: z.number().int().positive().max(MAX_TIMELINE_FRAMES),
  narration: NarrationTrackSchema,
  clips: z.array(ClipSchema).min(1),
  captions: z.array(CaptionSchema).default([]),
  music: MusicTrackSchema.optional(),
});

export type Timeline = z.infer<typeof TimelineSchema>;
export type TimelineClip = z.infer<typeof ClipSchema>;
export type TimelineCaption = z.infer<typeof CaptionSchema>;

export interface TimelineValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  timeline?: Timeline;
}

export function validateTimelineWithAssets(
  rawTimeline: unknown,
  assetsById: Map<string, AssetRecord>,
): TimelineValidationResult {
  const parsed = TimelineSchema.safeParse(rawTimeline);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      warnings: [],
    };
  }

  const timeline = parsed.data;
  const errors: string[] = [];
  const warnings: string[] = [];

  if (timeline.canvas.width !== 1080 || timeline.canvas.height !== 1920 || timeline.canvas.fps !== 30) {
    errors.push(
      `Unsupported canvas ${timeline.canvas.width}x${timeline.canvas.height}@${timeline.canvas.fps}; expected 1080x1920@30`,
    );
  }

  const narrationAsset = assetsById.get(timeline.narration.assetId);
  if (!narrationAsset || narrationAsset.status !== 'ready') {
    errors.push(`Narration asset not found or not ready: ${timeline.narration.assetId}`);
  } else if (
    !narrationAsset.mimeType.startsWith('audio/') &&
    !narrationAsset.mimeType.startsWith('video/')
  ) {
    errors.push(
      `Narration asset (${timeline.narration.assetId}) has unsupported mimeType: ${narrationAsset.mimeType}`,
    );
  }
  if (timeline.narration.startFrame >= timeline.durationInFrames) {
    errors.push(
      `narration.startFrame (${timeline.narration.startFrame}) must be less than durationInFrames (${timeline.durationInFrames})`,
    );
  }

  if (timeline.music) {
    const musicAsset = assetsById.get(timeline.music.assetId);
    if (!musicAsset || musicAsset.status !== 'ready') {
      errors.push(`Music asset not found or not ready: ${timeline.music.assetId}`);
    } else if (!musicAsset.mimeType.startsWith('audio/')) {
      errors.push(
        `Music asset (${timeline.music.assetId}) must be audio/*, got: ${musicAsset.mimeType}`,
      );
    }
    if (timeline.music.startFrame >= timeline.durationInFrames) {
      errors.push(
        `music.startFrame (${timeline.music.startFrame}) must be less than durationInFrames (${timeline.durationInFrames})`,
      );
    }
  }

  const fps = timeline.canvas.fps;
  for (let i = 0; i < timeline.clips.length; i++) {
    const clip = timeline.clips[i];
    if (clip.endFrame > timeline.durationInFrames) {
      errors.push(`clips[${i}] endFrame (${clip.endFrame}) exceeds durationInFrames (${timeline.durationInFrames})`);
    }
    const asset = assetsById.get(clip.assetId);
    if (!asset || asset.status !== 'ready') {
      errors.push(`clips[${i}] asset not found or not ready: ${clip.assetId}`);
      continue;
    }

    if (clip.kind === 'image' && !asset.mimeType.startsWith('image/')) {
      errors.push(
        `clips[${i}] kind is "image" but asset (${clip.assetId}) has mimeType ${asset.mimeType}`,
      );
      continue;
    }
    if (
      (clip.kind === 'avatar' || clip.kind === 'broll') &&
      !asset.mimeType.startsWith('video/') &&
      !asset.mimeType.startsWith('image/')
    ) {
      errors.push(
        `clips[${i}] kind is "${clip.kind}" but asset (${clip.assetId}) has incompatible mimeType ${asset.mimeType}`,
      );
      continue;
    }

    const isVideoAsset =
      clip.kind !== 'image' &&
      asset.mimeType.startsWith('video/') &&
      typeof asset.durationMs === 'number' &&
      asset.durationMs > 0;

    if (isVideoAsset && asset.durationMs !== null) {
      const sourceFrames = Math.round((asset.durationMs / 1000) * fps);
      const requiredFrames = clip.sourceStartFrame + (clip.endFrame - clip.startFrame);
      const shortfall = requiredFrames - sourceFrames;
      if (shortfall > 3) {
        errors.push(
          `clips[${i}] (${clip.assetId}) requires ${requiredFrames} frames from source, but source has ${sourceFrames} frames (shortfall ${shortfall} > 3)`,
        );
      } else if (shortfall > 0) {
        warnings.push(
          `clips[${i}] (${clip.assetId}) has ${shortfall}-frame tail shortfall; renderer will hold last frame`,
        );
      }
    }
  }

  for (let i = 0; i < timeline.captions.length; i++) {
    const cap = timeline.captions[i];
    if (cap.endFrame > timeline.durationInFrames) {
      errors.push(`captions[${i}] endFrame (${cap.endFrame}) exceeds durationInFrames (${timeline.durationInFrames})`);
    }
    if (i > 0) {
      const prev = timeline.captions[i - 1];
      if (cap.startFrame < prev.startFrame) {
        warnings.push(`captions[${i}] starts before previous caption (${cap.startFrame} < ${prev.startFrame})`);
      } else if (cap.startFrame < prev.endFrame) {
        warnings.push(`captions[${i}] overlaps previous caption (${cap.startFrame} < ${prev.endFrame})`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    timeline: errors.length === 0 ? timeline : undefined,
  };
}
