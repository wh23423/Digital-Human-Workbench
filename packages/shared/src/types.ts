export type AssetKind = 'portrait' | 'avatar' | 'broll' | 'image' | 'audio' | 'music' | 'narration';

export interface AssetRecord {
  id: string;
  projectId: string;
  kind: AssetKind;
  name: string;
  mimeType: string;
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  fps: number | null;
  status: 'pending' | 'ready' | 'failed';
  createdAt: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  createdAt: string;
}

export interface DraftRecord {
  id: string;
  projectId: string;
  revision: number;
  templateId: string;
  templateVersion: string;
  narrationAssetId: string | null;
  timelineJson: string;
  status: 'draft' | 'ready' | 'frozen';
  createdAt: string;
}

export type JobType = 'narration' | 'draft' | 'avatar_clips' | 'render';
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface JobRecord {
  id: string;
  projectId: string;
  type: JobType;
  status: JobStatus;
  stage: string | null;
  progress: number;
  draftRevision: number | null;
  idempotencyKey: string | null;
  requestHash: string | null;
  payloadJson: string | null;
  resultJson: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempt: number;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface RenderClaimRequest {
  workerId: string;
  supportedTemplates: Array<{ templateId: string; templateVersion: string }>;
}

export interface RenderAssetDownloadInfo {
  assetId: string;
  kind: AssetKind;
  mimeType: string;
  url: string;
  sha256: string;
  sizeBytes: number;
}

export interface RenderClaimResponse {
  jobId: string;
  projectId: string;
  draftRevision: number;
  attempt: number;
  leaseToken: string;
  leaseExpiresAt: string;
  templateId: string;
  templateVersion: string;
  timeline: import('./timeline.js').Timeline;
  assets: Record<string, RenderAssetDownloadInfo>;
  outputUploadUrl: string;
  outputKey: string;
}

export interface RenderHeartbeatRequest {
  workerId: string;
  leaseToken: string;
  stage: 'downloading' | 'rendering' | 'verifying' | 'uploading';
  progress: number;
  refreshUrls?: boolean;
}

export interface RenderHeartbeatResponse {
  leaseExpiresAt: string;
  assets?: Record<string, RenderAssetDownloadInfo>;
  outputUploadUrl?: string;
}

export interface RenderCompleteRequest {
  workerId: string;
  leaseToken: string;
  outputKey: string;
  durationMs: number;
  width: number;
  height: number;
  sizeBytes: number;
  videoCodec: string;
  audioCodec: string | null;
  sha256: string;
}

export interface RenderFailRequest {
  workerId: string;
  leaseToken: string;
  stage: string;
  errorCode: string;
  errorMessage: string;
  retryable: boolean;
}

export type HeyGenAuthStatus =
  | 'unconfigured'
  | 'authenticated'
  | 'authenticated_read_only'
  | 'invalid_or_expired'
  | 'insufficient_balance'
  | 'forbidden'
  | 'query_failed';

export type HeyGenBillingType =
  | 'wallet'
  | 'subscription'
  | 'usage_based'
  | 'unknown';

export type HeyGenAvatarModel = 'heygen-avatar-6-turbo' | 'heygen-avatar-6';
export type HeyGenResolution = '1080p' | '2k';
export type AvatarChannel = 'auto' | 'heygen-direct' | 'fal-heygen' | 'local-ffmpeg';

export interface HeyGenConfigView {
  configured: boolean;
  source: 'database' | 'env' | 'none';
  maskedApiKey: string;
  baseUrl: string;
  defaultModel: HeyGenAvatarModel;
  defaultResolution: HeyGenResolution;
  updatedAt?: string;
}

export interface HeyGenAccountSummary {
  username?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  billingType: HeyGenBillingType;
  walletBalanceUsd?: number | null;
  walletCurrency?: string | null;
  subscriptionPlan?: string | null;
  premiumCreditsRemaining?: number | null;
  premiumCreditsResetsAt?: number | null;
  addOnCreditsRemaining?: number | null;
  usageSpendingUsd?: number | null;
  usageCapUsd?: number | null;
}

export interface HeyGenKeyInfo {
  name?: string;
  scopeMode?: string;
  scopes?: string[];
  expiresAt?: string | null;
}

export interface HeyGenUsageSpec {
  apiVersion: 'v3';
  authHeader: 'X-Api-Key';
  docsUrl: string;
  apiKeySettingsUrl: string;
  clipDurationRangeSec: { min: number; max: number };
  billingRule: string;
  shortClipToleranceNote: string;
  models: Array<{
    model: HeyGenAvatarModel;
    label: string;
    creditsPerSec1080p: number;
    usdPerSec1080p: number;
    creditsPerSec2k: number;
    usdPerSec2k: number;
  }>;
}

export interface HeyGenStatusResponse {
  status: HeyGenAuthStatus;
  loggedIn: boolean;
  readyToGenerate: boolean;
  message: string;
  errorCode?: string;
  requestId?: string;
  /** Upstream text for logs or an expandable detail. Not shown as the primary message. */
  technicalDetail?: string;
  checkedAt: string;
  config: HeyGenConfigView;
  account?: HeyGenAccountSummary;
  apiKeyInfo?: HeyGenKeyInfo;
}

export interface HeyGenPreflightResponse {
  ready: boolean;
  status: HeyGenAuthStatus;
  warnings: string[];
  blockers: string[];
  estimatedDurationSec: number;
  estimatedCredits: number;
  estimatedUsd: number;
  model: HeyGenAvatarModel;
  resolution: HeyGenResolution;
  statusSummary: HeyGenStatusResponse;
  usageSpec: HeyGenUsageSpec;
}

export interface HeyGenConfigUpdateRequest {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: HeyGenAvatarModel;
  defaultResolution?: HeyGenResolution;
  verify?: boolean;
}

export interface HeyGenConfigUpdateResponse {
  saved: boolean;
  verified: boolean;
  preservedExistingKey?: boolean;
  status: HeyGenStatusResponse;
}

export interface HeyGenVerifyRequest {
  apiKey?: string;
  baseUrl?: string;
}

export interface HeyGenConfigDeleteResponse {
  cleared: boolean;
  status: HeyGenStatusResponse;
}

export interface AvatarClipGenerationRequest {
  requestId?: string;
  portraitAssetId?: string;
  performancePrompt?: string;
  channel?: AvatarChannel;
  model?: HeyGenAvatarModel;
  resolution?: HeyGenResolution;
  /** When false, auto mode returns the upstream error instead of a local still. Defaults to true. */
  allowLocalFallback?: boolean;
}

export interface GeneratedAvatarClipInfo {
  clipIndex: number;
  assetId: string;
  cached: boolean;
  provider: string;
  providerJobId?: string | null;
  degraded?: boolean;
  degradedFrom?: string | null;
  degradedReason?: string | null;
  /** True when auto mode substituted a local still after the paid provider failed. */
  fallback?: boolean;
  fallbackReason?: string | null;
  fallbackCode?: string | null;
}

export interface AvatarClipGenerationResponse {
  revision: number;
  jobId: string;
  clipsGenerated: number;
  channelUsed?: string;
  degraded?: boolean;
  degradedFrom?: string | null;
  degradedReason?: string | null;
  fallback?: boolean;
  fallbackReason?: string | null;
  fallbackCode?: string | null;
  draft: DraftRecord;
  timeline: import('./timeline.js').Timeline;
  assetUrls: Record<string, { url: string; mimeType: string; kind: string }>;
  generatedClips: GeneratedAvatarClipInfo[];
}

export type AvatarProfileStatus =
  | 'draft'
  | 'local_ready'
  | 'heygen_synced'
  | 'sync_error';

export interface AvatarProfileQualityCheck {
  passed: boolean;
  width?: number | null;
  height?: number | null;
  aspectRatio?: string;
  fileSizeBytes?: number;
  mimeType?: string;
  warnings: string[];
  issues: string[];
}

export interface AvatarProfileStepLog {
  step: string;
  status: 'done' | 'skipped' | 'warning' | 'error';
  detail: string;
  at: string;
}

export interface AvatarProfileRecord {
  id: string;
  projectId: string;
  name: string;
  description: string;
  primaryImageAssetId: string;
  primaryImageUrl: string | null;
  lookAssetIds: string[];
  lookImageUrls: string[];
  voiceAssetId: string | null;
  voiceAssetUrl: string | null;
  voiceRefText: string;
  defaultModel: HeyGenAvatarModel;
  defaultResolution: HeyGenResolution;
  motionPrompt: string;
  status: AvatarProfileStatus;
  isDefault: boolean;
  heygenAssetId: string | null;
  heygenAvatarId: string | null;
  localArchiveDir: string;
  qualityCheck: AvatarProfileQualityCheck | null;
  agentLogs: AvatarProfileStepLog[];
  lastConfiguredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AvatarProfileCreateRequest {
  projectId?: string;
  name: string;
  description?: string;
  primaryImageAssetId: string;
  lookAssetIds?: string[];
  voiceAssetId?: string | null;
  voiceRefText?: string;
  defaultModel?: HeyGenAvatarModel;
  defaultResolution?: HeyGenResolution;
  motionPrompt?: string;
  autoConfigure?: boolean;
  setAsDefault?: boolean;
}

export interface AvatarProfileUpdateRequest {
  name?: string;
  description?: string;
  primaryImageAssetId?: string;
  lookAssetIds?: string[];
  voiceAssetId?: string | null;
  voiceRefText?: string;
  defaultModel?: HeyGenAvatarModel;
  defaultResolution?: HeyGenResolution;
  motionPrompt?: string;
  reconfigure?: boolean;
}

export interface AvatarProfileConfigureResponse {
  profile: AvatarProfileRecord;
  configured: boolean;
  heygenSynced: boolean;
  message: string;
}

export type BreezeCloudAuthStatus =
  | 'unconfigured'
  | 'authenticated'
  | 'invalid_or_expired'
  | 'insufficient_balance'
  | 'key_budget_exceeded'
  | 'forbidden'
  | 'query_failed';

export type BreezeCloudModelId = 'breeze-tts-2' | 'breeze-tts-2-multilingual';

export interface BreezeCloudConfigView {
  configured: boolean;
  source: 'database' | 'env' | 'none';
  maskedApiKey: string;
  baseUrl: string;
  defaultModel: BreezeCloudModelId;
  defaultVoiceId: string;
  updatedAt?: string;
}

export interface BreezeCloudKeyInfo {
  id: string;
  name: string;
  prefix: string;
  status: string;
  creditLimit: number | null;
  creditUsed: number;
  creditReserved: number;
  creditRemaining: number | null;
}

export interface BreezeCloudTopupItem {
  topupId: string | null;
  amount: number | null;
  status: string | null;
  createdAt: string | null;
}

export interface BreezeCloudBalanceSummary {
  balance: number;
  balanceMillicredits: number | null;
  settlementPending: boolean;
  settlementIntervalSeconds: number;
  topups: BreezeCloudTopupItem[];
}

export interface BreezeCloudEntitlements {
  planCode: string;
  status: string;
  billingInterval: string | null;
  cancelAtPeriodEnd: boolean;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  monthlyCreativeCredits: number;
  savedVoiceLimit: number;
  savedProjectLimit: number;
  maxConcurrentGenerations: number;
  studioLongFormAccess: boolean;
  commercialUseAllowed: boolean;
}

export interface BreezeCloudUsageSpec {
  apiVersion: 'v1';
  authHeader: 'xi-api-key';
  baseUrl: string;
  docsUrl: string;
  apiKeySettingsUrl: string;
  voiceLibraryUrl: string;
  usageDashboardUrl: string;
  maxCharsPerRequest: number;
  billingRule: string;
  topupRule: string;
  models: Array<{
    modelId: BreezeCloudModelId;
    label: string;
    description: string;
  }>;
}

export interface BreezeCloudStatusResponse {
  status: BreezeCloudAuthStatus;
  loggedIn: boolean;
  readyToGenerate: boolean;
  message: string;
  errorCode?: string;
  requestId?: string;
  checkedAt: string;
  config: BreezeCloudConfigView;
  apiKeyInfo?: BreezeCloudKeyInfo;
  balance?: BreezeCloudBalanceSummary;
  entitlements?: BreezeCloudEntitlements;
}

export interface BreezeCloudPreflightResponse {
  ready: boolean;
  status: BreezeCloudAuthStatus;
  warnings: string[];
  blockers: string[];
  textCharacters: number;
  cjkCharacters: number;
  otherCharacters: number;
  billableUnits: number;
  estimatedCredits: number;
  segmentCount: number;
  modelId: BreezeCloudModelId;
  statusSummary: BreezeCloudStatusResponse;
  usageSpec: BreezeCloudUsageSpec;
}

export interface BreezeCloudConfigUpdateRequest {
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: BreezeCloudModelId;
  defaultVoiceId?: string;
  verify?: boolean;
}

export interface BreezeCloudConfigUpdateResponse {
  saved: boolean;
  verified: boolean;
  preservedExistingKey?: boolean;
  status: BreezeCloudStatusResponse;
}

export interface BreezeCloudVerifyRequest {
  apiKey?: string;
  baseUrl?: string;
}

export interface BreezeCloudConfigDeleteResponse {
  cleared: boolean;
  status: BreezeCloudStatusResponse;
}

export interface BreezeCloudVoice {
  voiceId: string;
  name: string;
  origin: string;
  voiceType: string;
  tags: string[];
  isFavorited: boolean;
  previewUrl: string | null;
  description: string | null;
  languageCode: string;
  gender: string | null;
  age: string | null;
  tone: string[];
  accent: string | null;
  createdAtUnix: number | null;
}

export interface BreezeCloudVoiceListResponse {
  voices: BreezeCloudVoice[];
  hasMore: boolean;
  nextPageToken: string | null;
  total: number;
  page: number;
  pageSize: number;
}

export interface BreezeCloudDesignPreview {
  generatedVoiceId: string;
  audioDataUrl: string;
  mediaType: string;
  durationSecs: number | null;
}

export interface BreezeCloudDesignPreviewResponse {
  previews: BreezeCloudDesignPreview[];
  text: string;
  usage?: {
    textCharacters: number;
    cjkCharacters: number;
    otherCharacters: number;
    billableUnits: number;
  } | null;
}

export interface BreezeCloudClonePreviewResponse {
  generatedVoiceId: string;
  requiresVerification: boolean;
  previewAudioUrl: string | null;
  usage?: {
    textCharacters: number;
    cjkCharacters: number;
    otherCharacters: number;
    billableUnits: number;
  } | null;
}
