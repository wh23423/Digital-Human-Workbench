import React from 'react';
import { Composition, type CalculateMetadataFunction } from 'remotion';
import { VerticalExplainer } from './VerticalExplainer.js';
import { TEMPLATE_ID, type VerticalExplainerProps } from './types.js';

const defaultProps: VerticalExplainerProps = {
  timeline: {
    schemaVersion: 1,
    templateId: 'vertical-explainer',
    templateVersion: '1.0.0',
    canvas: { width: 1080, height: 1920, fps: 30 },
    durationInFrames: 450,
    narration: { assetId: 'demo_narration', startFrame: 0 },
    clips: [
      {
        assetId: 'demo_clip',
        kind: 'image',
        startFrame: 0,
        endFrame: 450,
        sourceStartFrame: 0,
      },
    ],
    captions: [{ text: '数字人工作台预览模板', startFrame: 0, endFrame: 120 }],
  },
  assetUrls: {},
};

const calculateMetadata: CalculateMetadataFunction<VerticalExplainerProps> = ({
  props,
}) => {
  const tl = props.timeline ?? defaultProps.timeline;
  return {
    durationInFrames: Math.max(1, tl.durationInFrames),
    width: tl.canvas.width || 1080,
    height: tl.canvas.height || 1920,
    fps: tl.canvas.fps || 30,
  };
};

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id={TEMPLATE_ID}
      component={VerticalExplainer as unknown as React.ComponentType<Record<string, unknown>>}
      durationInFrames={450}
      fps={30}
      width={1080}
      height={1920}
      defaultProps={defaultProps as unknown as Record<string, unknown>}
      calculateMetadata={calculateMetadata as unknown as CalculateMetadataFunction<Record<string, unknown>>}
    />
  );
};
