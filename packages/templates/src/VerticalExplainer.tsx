import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Img,
  OffthreadVideo,
  Sequence,
  interpolate,
  useCurrentFrame,
} from 'remotion';
import type { TimelineClip } from '@dh/shared';
import type { ResolvedAssetMedia, VerticalExplainerProps } from './types.js';

const FONT_FAMILY =
  "'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', 'Heiti SC', sans-serif";

const ClipLayer: React.FC<{
  clip: TimelineClip;
  media?: ResolvedAssetMedia;
}> = ({ clip, media }) => {
  const frame = useCurrentFrame();
  const duration = Math.max(1, clip.endFrame - clip.startFrame);

  if (!media?.url) {
    return (
      <AbsoluteFill
        style={{
          backgroundColor: '#111827',
          justifyContent: 'center',
          alignItems: 'center',
          color: '#9ca3af',
          fontFamily: FONT_FAMILY,
          fontSize: 36,
        }}
      >
        Missing asset: {clip.assetId}
      </AbsoluteFill>
    );
  }

  const isImage =
    clip.kind === 'image' || media.mimeType.startsWith('image/');

  if (isImage) {
    const scale = interpolate(frame, [0, duration], [1.0, 1.06], {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
    });
    return (
      <AbsoluteFill style={{ backgroundColor: '#090d16', overflow: 'hidden' }}>
        <Img
          src={media.url}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            transform: `scale(${scale})`,
          }}
        />
      </AbsoluteFill>
    );
  }

  return (
    <AbsoluteFill style={{ backgroundColor: '#090d16', overflow: 'hidden' }}>
      <OffthreadVideo
        src={media.url}
        startFrom={clip.sourceStartFrame}
        muted={clip.muted ?? true}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
        }}
      />
    </AbsoluteFill>
  );
};

export const VerticalExplainer: React.FC<VerticalExplainerProps> = ({
  timeline,
  assetUrls,
}) => {
  const frame = useCurrentFrame();
  const narrationMedia = assetUrls[timeline.narration.assetId];
  const musicMedia = timeline.music ? assetUrls[timeline.music.assetId] : undefined;

  const activeCaption = timeline.captions.find(
    (c) => frame >= c.startFrame && frame < c.endFrame,
  );

  return (
    <AbsoluteFill style={{ backgroundColor: '#05070c' }}>
      {timeline.clips.map((clip, idx) => {
        const durationInFrames = Math.max(1, clip.endFrame - clip.startFrame);
        return (
          <Sequence
            key={`${clip.assetId}-${clip.startFrame}-${idx}`}
            from={clip.startFrame}
            durationInFrames={durationInFrames}
          >
            <ClipLayer clip={clip} media={assetUrls[clip.assetId]} />
          </Sequence>
        );
      })}

      {/* Subtle bottom gradient for caption legibility */}
      <AbsoluteFill
        style={{
          pointerEvents: 'none',
          background:
            'linear-gradient(180deg, rgba(0,0,0,0) 62%, rgba(0,0,0,0.68) 100%)',
        }}
      />

      {/* Captions safe zone (bottom 220px clear of short-video UI) */}
      {activeCaption ? (
        <AbsoluteFill
          style={{
            pointerEvents: 'none',
            justifyContent: 'flex-end',
            alignItems: 'center',
            paddingBottom: 240,
            paddingLeft: 64,
            paddingRight: 64,
          }}
        >
          <div
            style={{
              fontFamily: FONT_FAMILY,
              fontSize: 44,
              fontWeight: 700,
              lineHeight: 1.38,
              color: '#ffffff',
              textAlign: 'center',
              backgroundColor: 'rgba(10, 14, 23, 0.78)',
              border: '2px solid rgba(255, 255, 255, 0.16)',
              borderRadius: 20,
              padding: '18px 30px',
              boxShadow: '0 12px 32px rgba(0, 0, 0, 0.45)',
              maxWidth: '92%',
              wordBreak: 'break-word',
            }}
          >
            {activeCaption.text}
          </div>
        </AbsoluteFill>
      ) : null}

      {/* Main narration track */}
      {narrationMedia?.url ? (
        <Sequence from={timeline.narration.startFrame}>
          <Audio src={narrationMedia.url} volume={1} />
        </Sequence>
      ) : null}

      {/* Optional background music track */}
      {timeline.music && musicMedia?.url ? (
        <Sequence from={timeline.music.startFrame}>
          <Audio src={musicMedia.url} volume={timeline.music.volume} loop />
        </Sequence>
      ) : null}
    </AbsoluteFill>
  );
};
