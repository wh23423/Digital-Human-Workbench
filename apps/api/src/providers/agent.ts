import type { AssetRecord, Timeline, TimelineCaption, TimelineClip } from '@dh/shared';
import { validateTimelineWithAssets } from '@dh/shared';
import { config } from '../config.js';

function findSentenceBoundary(
  captions: TimelineCaption[],
  targetFrame: number,
  minFrame: number,
  maxFrame: number,
): number {
  let best = targetFrame;
  let bestDist = Infinity;
  for (const cap of captions) {
    for (const candidate of [cap.startFrame, cap.endFrame]) {
      if (candidate >= minFrame && candidate <= maxFrame) {
        const dist = Math.abs(candidate - targetFrame);
        if (dist < bestDist) {
          bestDist = dist;
          best = candidate;
        }
      }
    }
  }
  return best;
}

function pushAvatarRangeWithSplit(
  clips: TimelineClip[],
  portraitAssetId: string,
  rangeStart: number,
  rangeEnd: number,
  captions: TimelineCaption[],
  fps = 30,
): void {
  const maxChunkFrames = 55 * fps; // Safely under HeyGen Avatar 6 60s max
  const minChunkFrames = 2 * fps; // HeyGen Avatar 6 2s min

  let cursor = rangeStart;
  while (cursor < rangeEnd) {
    const remaining = rangeEnd - cursor;
    if (remaining <= maxChunkFrames) {
      clips.push({
        assetId: portraitAssetId,
        kind: 'avatar',
        startFrame: cursor,
        endFrame: rangeEnd,
        sourceStartFrame: 0,
        muted: true,
      });
      break;
    }

    const targetEnd = cursor + maxChunkFrames;
    const minEnd = cursor + minChunkFrames;
    const maxEnd = Math.min(cursor + 58 * fps, rangeEnd - minChunkFrames);
    const splitAt =
      maxEnd > minEnd
        ? findSentenceBoundary(captions, targetEnd, minEnd, maxEnd)
        : Math.min(targetEnd, rangeEnd - minChunkFrames);

    const safeEnd = Math.max(cursor + 1, Math.min(rangeEnd, splitAt));
    clips.push({
      assetId: portraitAssetId,
      kind: 'avatar',
      startFrame: cursor,
      endFrame: safeEnd,
      sourceStartFrame: 0,
      muted: true,
    });
    cursor = safeEnd;
  }
}

export function buildRuleBasedTimeline(params: {
  narrationAsset: AssetRecord;
  portraitAsset: AssetRecord;
  brollAssets: AssetRecord[];
  musicAsset?: AssetRecord;
  captions: TimelineCaption[];
}): Timeline {
  const fps = 30;
  const durationMs = params.narrationAsset.durationMs ?? 15000;
  const durationInFrames = Math.max(60, Math.round((durationMs / 1000) * fps));

  const clips: TimelineClip[] = [];

  if (params.brollAssets.length === 0 || durationInFrames < 180) {
    pushAvatarRangeWithSplit(
      clips,
      params.portraitAsset.id,
      0,
      durationInFrames,
      params.captions,
      fps,
    );
  } else {
    const introTarget = Math.min(240, Math.round(durationInFrames * 0.25));
    const introEnd = findSentenceBoundary(
      params.captions,
      introTarget,
      60,
      Math.min(300, Math.floor(durationInFrames * 0.4)),
    );

    const outroTarget = Math.max(
      introEnd + 60,
      durationInFrames - Math.min(210, Math.round(durationInFrames * 0.22)),
    );
    const outroMin = introEnd + 45;
    const outroMax = durationInFrames - 60; // Keep outro >= 2.0s for HeyGen min limit

    if (outroMax < outroMin) {
      pushAvatarRangeWithSplit(
        clips,
        params.portraitAsset.id,
        0,
        durationInFrames,
        params.captions,
        fps,
      );
    } else {
      const outroStart = findSentenceBoundary(
        params.captions,
        outroTarget,
        outroMin,
        outroMax,
      );

      pushAvatarRangeWithSplit(
        clips,
        params.portraitAsset.id,
        0,
        introEnd,
        params.captions,
        fps,
      );

      // Fill middle B-roll slot without exceeding source video length
      let cursor = introEnd;
      let brollIdx = 0;
      while (cursor < outroStart) {
        const broll = params.brollAssets[brollIdx % params.brollAssets.length];
        brollIdx++;
        const isImage =
          broll.kind === 'image' || broll.mimeType.startsWith('image/');
        const maxBrollFrames =
          !isImage && broll.durationMs
            ? Math.max(30, Math.floor((broll.durationMs / 1000) * fps))
            : outroStart - cursor;

        const segmentEnd = Math.min(outroStart, cursor + maxBrollFrames);
        clips.push({
          assetId: broll.id,
          kind: isImage ? 'image' : 'broll',
          startFrame: cursor,
          endFrame: segmentEnd,
          sourceStartFrame: 0,
          muted: true,
        });
        cursor = segmentEnd;
      }

      pushAvatarRangeWithSplit(
        clips,
        params.portraitAsset.id,
        outroStart,
        durationInFrames,
        params.captions,
        fps,
      );
    }
  }

  return {
    schemaVersion: 1,
    templateId: 'vertical-explainer',
    templateVersion: '1.0.0',
    canvas: { width: 1080, height: 1920, fps },
    durationInFrames,
    narration: { assetId: params.narrationAsset.id, startFrame: 0 },
    clips,
    captions: params.captions,
    ...(params.musicAsset
      ? {
          music: {
            assetId: params.musicAsset.id,
            startFrame: 0,
            volume: 0.1,
          },
        }
      : {}),
  };
}

export async function generateDraftTimeline(params: {
  narrationAsset: AssetRecord;
  portraitAsset: AssetRecord;
  brollAssets: AssetRecord[];
  musicAsset?: AssetRecord;
  captions: TimelineCaption[];
  assetsById: Map<string, AssetRecord>;
}): Promise<{ timeline: Timeline; engine: string }> {
  const fallback = buildRuleBasedTimeline(params);

  if (!config.agentApiKey) {
    return { timeline: fallback, engine: 'local-rule-agent' };
  }

  try {
    const prompt = {
      narrationAssetId: params.narrationAsset.id,
      durationInFrames: fallback.durationInFrames,
      portraitAssetId: params.portraitAsset.id,
      brollAssets: params.brollAssets.map((a) => ({
        id: a.id,
        kind: a.kind,
        mimeType: a.mimeType,
        durationMs: a.durationMs,
      })),
      musicAssetId: params.musicAsset?.id ?? null,
      captions: params.captions,
      schemaExample: fallback,
    };

    const resp = await fetch(`${config.agentBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.agentApiKey}`,
      },
      body: JSON.stringify({
        model: config.agentModel,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'You are a video editing agent. Return only valid JSON matching the exact schemaExample structure for a 1080x1920 30fps vertical-explainer timeline.',
          },
          { role: 'user', content: JSON.stringify(prompt) },
        ],
      }),
    });

    if (!resp.ok) {
      return { timeline: fallback, engine: 'local-rule-agent' };
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      return { timeline: fallback, engine: 'local-rule-agent' };
    }

    const candidate = JSON.parse(content);
    const check = validateTimelineWithAssets(candidate, params.assetsById);
    if (check.ok && check.timeline) {
      return { timeline: check.timeline, engine: `llm:${config.agentModel}` };
    }
  } catch {
    // Fallback to deterministic rule engine
  }

  return { timeline: fallback, engine: 'local-rule-agent' };
}
