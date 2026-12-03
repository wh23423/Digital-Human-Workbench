import type { Timeline } from '@dh/shared';

export const TEMPLATE_ID = 'vertical-explainer';
export const TEMPLATE_VERSION = '1.0.0';

export interface ResolvedAssetMedia {
  url: string;
  mimeType: string;
  kind: string;
}

export interface VerticalExplainerProps {
  [key: string]: unknown;
  timeline: Timeline;
  assetUrls: Record<string, ResolvedAssetMedia>;
}
