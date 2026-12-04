import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AssetKind,
  AvatarChannel,
  AvatarProfileRecord,
  BreezeCloudStatusResponse,
  DraftRecord,
  HeyGenAvatarModel,
  HeyGenPreflightResponse,
  HeyGenResolution,
  HeyGenStatusResponse,
  JobRecord,
  Timeline,
} from '@dh/shared';
import {
  DEFAULT_UPLOAD_KIND,
  describeAvatarOutcome,
  generationBlockedByPreflight,
  heygenConfiguredForChannel,
  isGenerateShortcut,
  isSaveShortcut,
  paidGenerationConfirmText,
  paidGenerationNeedsConfirm,
} from '@dh/shared';
import {
  AssetUploadError,
  type AssetWithPreview,
  type AvatarClipsProgress,
  type BreezeDeployState,
  type BreezeStatus,
  type EnvDoctorReport,
  type ProjectOutputsResponse,
  type SystemMetrics,
  buildStorageDownloadHref,
  createAvatarProfile,
  createDemoAssets,
  createNarration,
  createProject,
  deleteAsset,
  formatApiError,
  generateAvatarClips,
  generateDraft,
  getAvatarClipsProgress,
  getBreezeCloudStatus,
  getBreezeDeployStatus,
  getBreezeStatus,
  getEnvDoctorCheck,
  getHealth,
  getHeyGenPreflight,
  getHeyGenStatus,
  getJobDownload,
  getJobStatus,
  getLatestDraft,
  getNarrationProgress,
  listAssets,
  listAvatarProfiles,
  listProjectOutputs,
  listProjects,
  openLocalFolder,
  startBreezeServer,
  stopBreezeServer,
  submitRender,
  subscribeSystemMetricsStream,
  unloadBreezeVram,
  updateDraft,
  retryAssetUpload,
  technicalApiDetail,
  uploadAssetFile,
} from './api.js';
import {
  HackerProgressBar,
  type HackerSynthState,
} from './components/HackerProgressBar.js';
import {
  AgentMcpDrawer,
  ApplePrismAgentButton,
} from './components/AgentMcpDrawer.js';
import { AvatarStudioPanel } from './components/AvatarStudioPanel.js';
import { BreezeCloudDrawer } from './components/BreezeCloudDrawer.js';
import {
  BreezeCloudStudio,
  type CloudSynthSubmitParams,
} from './components/BreezeCloudStudio.js';
import { BreezeLocalDeployModal } from './components/BreezeLocalDeployModal.js';
import { EnvDoctorModal } from './components/EnvDoctorModal.js';
import { DesktopTitlebar } from './components/DesktopTitlebar.js';
import { HeyGenDrawer } from './components/HeyGenDrawer.js';
import {
  KaikouCloneWizard,
  type SelectedClonedVoiceMeta,
} from './components/KaikouCloneWizard.js';
import { OutputsDrawer } from './components/OutputsDrawer.js';
import { VideoPreviewStudio } from './components/VideoPreviewStudio.js';

const ASSET_KIND_LABELS: Record<AssetKind, string> = {
  portrait: '形象图/视频',
  broll: '录屏/产品演示',
  image: '图片素材',
  audio: '参考人声',
  music: '背景配乐',
  avatar: '口播生成片段',
  narration: '合成旁白音频',
};

const GENERATED_ASSET_KINDS = new Set<AssetKind>(['avatar', 'narration']);

type VoiceMode = 'design' | 'clone' | 'direction' | 'recording';

const OFFICIAL_BREEZE_DEFAULTS = {
  cfgScale: 4.0,
  temperature: 0.9,
  depthTemperature: 0.9,
  topK: 50,
  topP: 1.0,
  repetitionPenalty: 1.1,
  doSample: true,
  maxNewTokens: 1500,
  seed: 42,
  speed: 1.0,
  pacePreset: 'normal' as const,
  paragraphPauseMs: 250,
  normalizeLoudness: false,
} as const;

type PacePreset = 'very-slow' | 'slow' | 'normal' | 'fast' | 'very-fast';

const PACE_OPTIONS: Array<{ id: PacePreset; label: string }> = [
  { id: 'very-slow', label: '极慢' },
  { id: 'slow', label: '舒缓' },
  { id: 'normal', label: '自然' },
  { id: 'fast', label: '明快' },
  { id: 'very-fast', label: '紧凑' },
];

const PAUSE_TAGS = [
  { label: '[停顿0.5s]', value: '[停顿0.5s]', title: '在光标处插入精确 0.5 秒静音停顿' },
  { label: '[停顿1.0s]', value: '[停顿1.0s]', title: '在光标处插入精确 1.0 秒静音停顿' },
  { label: '[停顿1.5s]', value: '[停顿1.5s]', title: '在光标处插入精确 1.5 秒静音停顿' },
];

const VOICE_PRESETS = [
  {
    id: 'warm-female',
    label: '知性女主播',
    instruction: '一位温柔自信的年轻女性，声音清晰，语气亲切，表达轻快而富有感染力。',
    params: { cfgScale: 4.0, temperature: 0.9, depthTemperature: 0.9, repetitionPenalty: 1.1 },
  },
  {
    id: 'tech-male',
    label: '沉稳科技男声',
    instruction: '一位沉稳专业的青年男性，音色低沉饱满，吐字清晰克制，适合科技产品讲解。',
    params: { cfgScale: 3.5, temperature: 0.85, depthTemperature: 0.85, repetitionPenalty: 1.12 },
  },
  {
    id: 'energetic-host',
    label: '活力带货解说',
    instruction: '充满活力的年轻女声，节奏明快，重音突出，热情有朝气，带有自然笑意。',
    params: { cfgScale: 3.5, temperature: 0.95, depthTemperature: 0.95, repetitionPenalty: 1.1 },
  },
  {
    id: 'news-anchor',
    label: '新闻播报腔',
    instruction: '标准普通话播音员，吐字字正腔圆，节奏稳重，权威可信。',
    params: { cfgScale: 4.0, temperature: 0.75, depthTemperature: 0.8, repetitionPenalty: 1.15 },
  },
  {
    id: 'story-teller',
    label: '温暖故事旁白',
    instruction: '柔和细腻的叙事旁白，语速略慢，带有温暖的陪伴感与画面感。',
    params: { cfgScale: 3.5, temperature: 0.9, depthTemperature: 0.9, repetitionPenalty: 1.1 },
  },
  {
    id: 'bilingual-vlog',
    label: '双语轻快博主',
    instruction: '自然随和的年轻人声音，中英文混读流畅，轻松像朋友聊天。',
    params: { cfgScale: 3.5, temperature: 0.9, depthTemperature: 0.9, repetitionPenalty: 1.1 },
  },
];

// Pure delivery/emotion directives for Direction mode — never override speaker gender or timbre
const DIRECTION_PRESETS = [
  {
    id: 'dir-natural',
    label: '自然聊天',
    instruction: '语气自然放松，像朋友面对面聊天，语速适中，停顿自然。',
    params: { cfgScale: 3.5, temperature: 0.9, depthTemperature: 0.9, repetitionPenalty: 1.1 },
  },
  {
    id: 'dir-pro',
    label: '专业讲解',
    instruction: '吐字清晰干练，节奏稳重有条理，重点处略微加重语气。',
    params: { cfgScale: 3.5, temperature: 0.85, depthTemperature: 0.85, repetitionPenalty: 1.12 },
  },
  {
    id: 'dir-upbeat',
    label: '热情活泼',
    instruction: '语气轻快有活力，带着自然笑意，节奏明快有感染力。',
    params: { cfgScale: 3.5, temperature: 0.95, depthTemperature: 0.95, repetitionPenalty: 1.1 },
  },
  {
    id: 'dir-warm',
    label: '温和走心',
    instruction: '语速略微放慢，语气柔和温暖，带有娓娓道来的陪伴感。',
    params: { cfgScale: 3.5, temperature: 0.9, depthTemperature: 0.9, repetitionPenalty: 1.1 },
  },
  {
    id: 'dir-confident',
    label: '坚定有力',
    instruction: '语调果断自信，重音利落清晰，充满说服力与节奏感。',
    params: { cfgScale: 4.0, temperature: 0.8, depthTemperature: 0.85, repetitionPenalty: 1.12 },
  },
  {
    id: 'dir-whisper',
    label: '悬念低语',
    instruction: '压低音量与语气，放缓语速，营造克制的神秘感与悬念张力。',
    params: { cfgScale: 4.0, temperature: 0.85, depthTemperature: 0.85, repetitionPenalty: 1.1 },
  },
];

const OFFICIAL_EXAMPLES = [
  {
    id: 'official-zh-laugh',
    label: '中文笑声 · 官方示例',
    mode: 'design' as VoiceMode,
    instruction: '一位温柔自信的年轻女性，声音清晰，语气亲切，表达轻快而富有感染力。',
    text: '[笑] 欢迎来到今晚的故事时间，让我们一起开始吧。',
    cfgScale: 4.0,
    temperature: 0.9,
    depthTemperature: 0.9,
    repetitionPenalty: 1.1,
  },
  {
    id: 'workbench-zh-laugh',
    label: '工作台口播 · 自然带笑',
    mode: 'design' as VoiceMode,
    instruction: '一位温柔自信的年轻女性，声音清晰，语气亲切，表达轻快而富有感染力。',
    text: '[笑] 欢迎使用数字人工作台。这一段示例用来试听当前语音，并生成竖屏成片。',
    cfgScale: 3.5,
    temperature: 0.9,
    depthTemperature: 0.9,
    repetitionPenalty: 1.1,
  },
  {
    id: 'official-en-sigh',
    label: 'English Sigh · Official',
    mode: 'design' as VoiceMode,
    instruction: 'A warm, thoughtful young woman with a clear voice and a calm, reflective delivery.',
    text: '(sigh) Welcome aboard. Your journey begins now.',
    cfgScale: 4.0,
    temperature: 0.9,
    depthTemperature: 0.9,
    repetitionPenalty: 1.1,
  },
];

const VOCAL_EVENTS_ZH = [
  { label: '[笑]', value: '[笑]', title: '中文轻笑/笑声（官方建议置于句首或停顿处，后接空格）' },
  { label: '[叹气]', value: '[叹气]', title: '中文叹气声' },
  { label: '[清嗓]', value: '[清嗓]', title: '中文清嗓声' },
  { label: '[咳嗽]', value: '[咳嗽]', title: '中文咳嗽声' },
];

const VOCAL_EVENTS_EN = [
  { label: '(laugh)', value: '(laugh)', title: 'English laugh (for English scripts)' },
  { label: '(sigh)', value: '(sigh)', title: 'English sigh (for English scripts)' },
  { label: '(clears throat)', value: '(clears throat)', title: 'English clears throat' },
  { label: '(cough)', value: '(cough)', title: 'English cough' },
];

const EDGE_TTS_VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖女声 (zh-CN)' },
  { id: 'zh-CN-YunxiNeural', label: '云希 · 阳光男声 (zh-CN)' },
  { id: 'zh-CN-YunjianNeural', label: '云健 · 沉稳解说男声 (zh-CN)' },
  { id: 'zh-CN-XiaoyiNeural', label: '晓伊 · 甜美轻快女声 (zh-CN)' },
  { id: 'zh-CN-YunyangNeural', label: '云扬 · 专业新闻男声 (zh-CN)' },
  { id: 'en-US-AriaNeural', label: 'Aria · 自然英文女声 (en-US)' },
];

const INITIAL_SYNTH_STATE: HackerSynthState = {
  active: false,
  status: 'idle',
  requestId: '',
  engineLabel: 'BREEZE_V2_CUDA',
  modeLabel: 'VOICE_DESIGN',
  stage: 'init',
  progress: 0,
  logs: [],
  startedAt: 0,
  finishedAt: null,
  seed: OFFICIAL_BREEZE_DEFAULTS.seed,
  cfgScale: OFFICIAL_BREEZE_DEFAULTS.cfgScale,
  temperature: OFFICIAL_BREEZE_DEFAULTS.temperature,
  depthTemperature: OFFICIAL_BREEZE_DEFAULTS.depthTemperature,
  repetitionPenalty: OFFICIAL_BREEZE_DEFAULTS.repetitionPenalty,
};

function barTone(pct: number | null | undefined): string {
  const n = pct ?? 0;
  if (n >= 88) return 'hot';
  if (n >= 70) return 'warn';
  return '';
}

function fmtGb(mb: number | null | undefined): string {
  if (mb == null) return '-';
  return `${(mb / 1024).toFixed(1)} GB`;
}

function formatHeyGenBalanceShort(status: HeyGenStatusResponse | null): string {
  const account = status?.account;
  if (!account) return '';
  if (account.billingType === 'wallet') {
    return `$${(account.walletBalanceUsd ?? 0).toFixed(2)}`;
  }
  if (account.billingType === 'subscription') {
    return `${account.premiumCreditsRemaining ?? 0} 积分`;
  }
  if (account.billingType === 'usage_based') {
    const used = `$${(account.usageSpendingUsd ?? 0).toFixed(2)}`;
    return account.usageCapUsd != null ? `${used}/$${account.usageCapUsd.toFixed(0)}` : used;
  }
  return '';
}

function formatHeyGenHeaderPillText(status: HeyGenStatusResponse | null): string {
  const s = status?.status ?? 'unconfigured';
  const bal = formatHeyGenBalanceShort(status);
  switch (s) {
    case 'authenticated':
      return bal ? `HeyGen 已就绪 · ${bal}` : 'HeyGen 已就绪';
    case 'authenticated_read_only':
      return 'HeyGen 只读权限';
    case 'invalid_or_expired':
      return 'HeyGen 凭证失效';
    case 'insufficient_balance':
      return bal ? `HeyGen 额度不足 · ${bal}` : 'HeyGen 额度不足';
    case 'forbidden':
      return 'HeyGen 权限受限';
    case 'query_failed':
      return 'HeyGen 查询异常';
    case 'unconfigured':
    default:
      return 'HeyGen 未配置';
  }
}

function formatBreezeCloudHeaderPillText(
  status: BreezeCloudStatusResponse | null,
): string {
  const s = status?.status ?? 'unconfigured';
  const bal =
    typeof status?.balance?.balance === 'number'
      ? `${status.balance.balance.toLocaleString()} 积分`
      : '';
  switch (s) {
    case 'authenticated':
      return bal ? `Breeze 云端 · ${bal}` : 'Breeze 云端就绪';
    case 'invalid_or_expired':
      return 'Breeze 云端失效';
    case 'insufficient_balance':
      return 'Breeze 积分不足';
    case 'key_budget_exceeded':
      return 'Breeze Key 预算耗尽';
    case 'forbidden':
      return 'Breeze 权限受限';
    case 'query_failed':
      return 'Breeze 云端异常';
    case 'unconfigured':
    default:
      return 'Breeze 云端未配置';
  }
}

/* Crisp uniform 15px SVG icons */
const IconUpload: React.FC = () => (
  <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="17 8 12 3 7 8" />
    <line x1="12" y1="3" x2="12" y2="15" />
  </svg>
);

const IconSpark: React.FC = () => (
  <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
  </svg>
);

const IconWave: React.FC = () => (
  <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2 12h2" />
    <path d="M6 8v8" />
    <path d="M10 4v16" />
    <path d="M14 7v10" />
    <path d="M18 9v6" />
    <path d="M22 12h-2" />
  </svg>
);

const IconFilm: React.FC = () => (
  <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="4" width="20" height="16" rx="2" />
    <path d="M7 4v16" />
    <path d="M17 4v16" />
    <path d="M2 12h20" />
  </svg>
);

const IconDownload: React.FC = () => (
  <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

const IconCheck: React.FC = () => (
  <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

const IconSpinner: React.FC = () => (
  <svg className="btn-icon spin-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
  </svg>
);

const IconChevronRight: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polyline points="9 18 15 12 9 6" />
  </svg>
);

const IconDice: React.FC = () => (
  <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="18" height="18" rx="3" />
    <circle cx="8.5" cy="8.5" r="1" fill="currentColor" />
    <circle cx="15.5" cy="8.5" r="1" fill="currentColor" />
    <circle cx="12" cy="12" r="1" fill="currentColor" />
    <circle cx="8.5" cy="15.5" r="1" fill="currentColor" />
    <circle cx="15.5" cy="15.5" r="1" fill="currentColor" />
  </svg>
);

const IconReset: React.FC = () => (
  <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
    <path d="M3 3v5h5" />
  </svg>
);

export const App: React.FC = () => {
  const projectHydratedRef = useRef(false);
  const [projectId, setProjectId] = useState('proj_default');
  const [workerOnline, setWorkerOnline] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(() => {
    if (typeof window === 'undefined') return true;
    return window.localStorage.getItem('dhw:onboardingDismissed') === '1';
  });
  const [draftConflict, setDraftConflict] = useState<string | null>(null);
  const [demoNotice, setDemoNotice] = useState<string | null>(null);
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [assets, setAssets] = useState<AssetWithPreview[]>([]);
  const [assetsExpanded, setAssetsExpanded] = useState(false);
  const [assetFilter, setAssetFilter] = useState<'source' | 'generated' | 'all'>('source');
  const [previewAssetId, setPreviewAssetId] = useState<string | null>(null);
  const [preselectedAvatarImage, setPreselectedAvatarImage] = useState<AssetWithPreview | null>(
    null,
  );
  const [avatarProfiles, setAvatarProfiles] = useState<AvatarProfileRecord[]>([]);
  const [selectedAvatarProfileId, setSelectedAvatarProfileId] = useState<string>('');
  const [selectedVoiceAssetId, setSelectedVoiceAssetId] = useState<string>('');
  const [avatarGenProgress, setAvatarGenProgress] = useState<AvatarClipsProgress | null>(null);
  const [avatarElapsedSec, setAvatarElapsedSec] = useState(0);
  const avatarPollRef = useRef<number | null>(null);
  const avatarTimerRef = useRef<number | null>(null);
  const [copiedAssetId, setCopiedAssetId] = useState<string | null>(null);
  const [uploadKind, setUploadKind] = useState<AssetKind>(DEFAULT_UPLOAD_KIND);
  const [retryFiles, setRetryFiles] = useState<Record<string, File>>({});
  const [allowLocalFallback, setAllowLocalFallback] = useState(() => {
    if (typeof window === 'undefined') return true;
    return window.localStorage.getItem('dhw:allowLocalFallback') !== '0';
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [agentOpen, setAgentOpen] = useState(false);
  const [agentRunning, setAgentRunning] = useState(false);
  const [heygenOpen, setHeygenOpen] = useState(false);
  const [heygenStatus, setHeygenStatus] = useState<HeyGenStatusResponse | null>(null);
  const [heygenConfigVersion, setHeygenConfigVersion] = useState(0);
  const [breezeCloudOpen, setBreezeCloudOpen] = useState(false);
  const [breezeDeployOpen, setBreezeDeployOpen] = useState(false);
  const [envDoctorOpen, setEnvDoctorOpen] = useState(false);
  const [envDoctorReport, setEnvDoctorReport] = useState<EnvDoctorReport | null>(null);
  const [perfExpanded, setPerfExpanded] = useState(false);
  const [prepExpanded, setPrepExpanded] = useState(true);
  const [showEnVocalTags, setShowEnVocalTags] = useState(false);
  const [breezeDeployState, setBreezeDeployState] = useState<BreezeDeployState | null>(null);
  const [breezeCloudStatus, setBreezeCloudStatus] =
    useState<BreezeCloudStatusResponse | null>(null);
  const [studioWorkspaceMode, setStudioWorkspaceMode] = useState<'local' | 'cloud'>('cloud');
  const studioModeUserPickedRef = useRef(false);
  const [selectedCloudVoiceMeta, setSelectedCloudVoiceMeta] = useState<{
    voiceId: string;
    name: string;
    previewUrl: string | null;
  } | null>(null);
  const [avatarChannel, setAvatarChannel] = useState<AvatarChannel>('auto');
  const [layoutMode, setLayoutMode] = useState<'full-avatar' | 'with-broll'>('full-avatar');
  const [heygenModel, setHeygenModel] = useState<HeyGenAvatarModel | ''>('');
  const [heygenResolution, setHeygenResolution] = useState<HeyGenResolution | ''>('');
  const [heygenPreflight, setHeygenPreflight] = useState<HeyGenPreflightResponse | null>(null);
  const [heygenPreflightLoading, setHeygenPreflightLoading] = useState(false);
  const [heygenPreflightError, setHeygenPreflightError] = useState<string | null>(null);
  const preflightSeqRef = useRef(0);
  const projectLoadSeqRef = useRef(0);
  const lastUrlRefreshAtRef = useRef(Date.now());
  const [breezeStatus, setBreezeStatus] = useState<BreezeStatus | null>(null);
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [metricsMode, setMetricsMode] = useState<'sse' | 'poll'>('sse');

  const [voiceMode, setVoiceMode] = useState<VoiceMode>('design');
  const [ttsEngine, setTtsEngine] = useState<'breeze-local' | 'edge-tts'>('breeze-local');
  const [edgeVoice, setEdgeVoice] = useState(EDGE_TTS_VOICES[0].id);
  const [designInstruction, setDesignInstruction] = useState(VOICE_PRESETS[0].instruction);
  const [directionInstruction, setDirectionInstruction] = useState(DIRECTION_PRESETS[0].instruction);
  const [selectedClonedVoiceMeta, setSelectedClonedVoiceMeta] =
    useState<SelectedClonedVoiceMeta | null>(null);
  const [voiceSummaryOpen, setVoiceSummaryOpen] = useState(false);
  const [voiceSummaryPlaying, setVoiceSummaryPlaying] = useState(false);
  const voiceSummaryRef = useRef<HTMLDivElement | null>(null);
  const voiceSummaryAudioRef = useRef<HTMLAudioElement | null>(null);
  const [refAudioAssetId, setRefAudioAssetId] = useState('');
  const [refText, setRefText] = useState('');
  const activeInstruction =
    voiceMode === 'direction' ? directionInstruction : designInstruction;
  const [cfgScale, setCfgScale] = useState<number>(OFFICIAL_BREEZE_DEFAULTS.cfgScale);
  const [temperature, setTemperature] = useState<number>(OFFICIAL_BREEZE_DEFAULTS.temperature);
  const [depthTemperature, setDepthTemperature] = useState<number>(
    OFFICIAL_BREEZE_DEFAULTS.depthTemperature,
  );
  const [topK, setTopK] = useState<number>(OFFICIAL_BREEZE_DEFAULTS.topK);
  const [topP, setTopP] = useState<number>(OFFICIAL_BREEZE_DEFAULTS.topP);
  const [repetitionPenalty, setRepetitionPenalty] = useState<number>(
    OFFICIAL_BREEZE_DEFAULTS.repetitionPenalty,
  );
  const [doSample, setDoSample] = useState<boolean>(OFFICIAL_BREEZE_DEFAULTS.doSample);
  const [maxNewTokens, setMaxNewTokens] = useState<number>(
    OFFICIAL_BREEZE_DEFAULTS.maxNewTokens,
  );
  const [seed, setSeed] = useState<number>(OFFICIAL_BREEZE_DEFAULTS.seed);
  const [speed, setSpeed] = useState<number>(OFFICIAL_BREEZE_DEFAULTS.speed);
  const [pacePreset, setPacePreset] = useState<PacePreset>(OFFICIAL_BREEZE_DEFAULTS.pacePreset);
  const [paragraphPauseMs, setParagraphPauseMs] = useState<number>(
    OFFICIAL_BREEZE_DEFAULTS.paragraphPauseMs,
  );
  const [normalizeLoudness, setNormalizeLoudness] = useState<boolean>(
    OFFICIAL_BREEZE_DEFAULTS.normalizeLoudness,
  );
  const [showAdvancedParams, setShowAdvancedParams] = useState(false);
  const [showOfficialGuide, setShowOfficialGuide] = useState(false);
  const [narrationText, setNarrationText] = useState(
    '[笑] 欢迎使用数字人工作台。这一段示例用来试听当前语音，并生成竖屏成片。',
  );
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [selectedAudioId, setSelectedAudioId] = useState('');
  const [narrationInfo, setNarrationInfo] = useState<{
    narrationAssetId: string;
    audioUrl: string;
    provider: string;
    inferenceMs?: number;
    durationMs?: number;
    captions: Timeline['captions'];
  } | null>(null);
  const [synthState, setSynthState] = useState<HackerSynthState>(INITIAL_SYNTH_STATE);
  const synthPollRef = useRef<number | null>(null);

  const [draft, setDraft] = useState<DraftRecord | null>(null);
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [timelineDirty, setTimelineDirty] = useState(false);
  const [avatarLog, setAvatarLog] = useState<string>('');

  const [outputs, setOutputs] = useState<ProjectOutputsResponse | null>(null);
  const [selectedPreviewClipId, setSelectedPreviewClipId] = useState<string | null>(null);
  const [outputsOpen, setOutputsOpen] = useState(false);
  const [outputsInitialTab, setOutputsInitialTab] = useState<'renders' | 'avatars'>('avatars');
  const [renderJob, setRenderJob] = useState<JobRecord | null>(null);
  const [renderDownloadUrl, setRenderDownloadUrl] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const renderPollRef = useRef<number | null>(null);

  const isIntermediateAsset = useCallback((a: AssetWithPreview) => {
    if (GENERATED_ASSET_KINDS.has(a.kind)) return true;
    const lower = a.name.toLowerCase();
    return (
      a.mimeType.startsWith('audio/') &&
      (lower.startsWith('kaikou') || lower.startsWith('voice_'))
    );
  }, []);

  const sourceAssetsCount = useMemo(
    () => assets.filter((a) => !isIntermediateAsset(a)).length,
    [assets, isIntermediateAsset],
  );
  const generatedAssetsCount = useMemo(
    () => assets.filter((a) => isIntermediateAsset(a)).length,
    [assets, isIntermediateAsset],
  );
  const filteredAssets = useMemo(() => {
    if (assetFilter === 'source') {
      return assets.filter((a) => !isIntermediateAsset(a));
    }
    if (assetFilter === 'generated') {
      return assets.filter((a) => isIntermediateAsset(a));
    }
    return assets;
  }, [assets, assetFilter, isIntermediateAsset]);

  const previewAsset = useMemo(
    () => assets.find((a) => a.id === previewAssetId) ?? null,
    [assets, previewAssetId],
  );

  const handleAvatarProfileActivated = useCallback((profile: AvatarProfileRecord) => {
    setSelectedAvatarProfileId(profile.id);
    setHeygenModel(profile.defaultModel);
    setHeygenResolution(profile.defaultResolution);
    if (profile.voiceAssetId) {
      setRefAudioAssetId(profile.voiceAssetId);
      if (profile.voiceRefText) {
        setRefText(profile.voiceRefText);
      }
    }
  }, []);

  const handleUseAvatarVoiceForClone = useCallback(
    (voiceAssetId: string, voiceRefText: string) => {
      setVoiceMode('clone');
      setTtsEngine('breeze-local');
      setRefAudioAssetId(voiceAssetId);
      if (voiceRefText) setRefText(voiceRefText);
    },
    [],
  );

  const handleProfilesChanged = useCallback((profiles: AvatarProfileRecord[]) => {
    setAvatarProfiles(profiles);
    setSelectedAvatarProfileId((prev) => {
      if (prev && profiles.some((p) => p.id === prev)) return prev;
      const def =
        profiles.find((p) => p.isDefault) ||
        profiles.find((p) => p.status === 'heygen_synced') ||
        profiles[0];
      return def ? def.id : '';
    });
  }, []);

  const refreshOutputs = useCallback(async (pid = projectId) => {
    try {
      const out = await listProjectOutputs(pid);
      setOutputs(out);
    } catch {
      // ignore transient errors
    }
  }, [projectId]);

  const closeAllDrawers = useCallback(() => {
    setAgentOpen(false);
    setHeygenOpen(false);
    setBreezeCloudOpen(false);
    setOutputsOpen(false);
  }, []);

  const openAgentDrawer = useCallback(() => {
    closeAllDrawers();
    setAgentOpen(true);
  }, [closeAllDrawers]);

  const openHeyGenDrawer = useCallback(() => {
    closeAllDrawers();
    setHeygenOpen(true);
  }, [closeAllDrawers]);

  const openBreezeCloudDrawer = useCallback(() => {
    closeAllDrawers();
    setBreezeCloudOpen(true);
  }, [closeAllDrawers]);

  const openOutputsCenter = useCallback(
    (tab: 'renders' | 'avatars' = 'avatars') => {
      closeAllDrawers();
      setOutputsInitialTab(tab);
      setOutputsOpen(true);
      void refreshOutputs(projectId);
    },
    [closeAllDrawers, projectId, refreshOutputs],
  );

  const scrollToStep = useCallback((stepId: string, expandPrep = false) => {
    if (expandPrep) setPrepExpanded(true);
    window.setTimeout(() => {
      document.getElementById(stepId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, expandPrep ? 40 : 0);
  }, []);

  const refreshAssets = async (pid = projectId) => {
    const [res, profRes, outRes] = await Promise.all([
      listAssets(pid),
      listAvatarProfiles(pid).catch(() => ({ profiles: [] as AvatarProfileRecord[] })),
      listProjectOutputs(pid).catch(() => null),
    ]);
    setAssets(res.assets);
    handleProfilesChanged(profRes.profiles);
    if (outRes) setOutputs(outRes);
    setNarrationInfo((prev) => {
      if (!prev) return prev;
      const match = res.assets.find((asset) => asset.id === prev.narrationAssetId);
      if (!match?.previewUrl || match.previewUrl === prev.audioUrl) return prev;
      return { ...prev, audioUrl: match.previewUrl };
    });
  };

  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      getHealth()
        .then((health) => {
          if (!cancelled) setWorkerOnline(Boolean(health.workerOnline));
        })
        .catch(() => {
          if (!cancelled) setWorkerOnline(false);
        });
    };
    tick();
    const timer = window.setInterval(tick, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const refreshBreeze = async () => {
    try {
      const st = await getBreezeStatus();
      setBreezeStatus(st);
    } catch {
      // ignore
    }
  };

  const refreshBreezeCloud = useCallback(async () => {
    try {
      const st = await getBreezeCloudStatus();
      setBreezeCloudStatus(st);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshBreezeCloud();
    getBreezeDeployStatus()
      .then((st) => setBreezeDeployState(st))
      .catch(() => {});
  }, [refreshBreezeCloud]);

  useEffect(() => {
    if (breezeDeployState?.status !== 'running') return;
    const timer = window.setInterval(() => {
      getBreezeDeployStatus()
        .then((st) => {
          setBreezeDeployState(st);
          if (st.status === 'completed') {
            void refreshBreeze();
          }
        })
        .catch(() => {});
    }, 1500);
    return () => window.clearInterval(timer);
  }, [breezeDeployState?.status]);

  // Breeze Cloud is now the default workspace mode; users can switch to Local GPU explicitly.

  const handleSelectStudioWorkspaceMode = useCallback((mode: 'local' | 'cloud') => {
    studioModeUserPickedRef.current = true;
    setStudioWorkspaceMode(mode);
  }, []);

  const handleBreezeCloudStatusUpdated = useCallback(
    (nextStatus: BreezeCloudStatusResponse) => {
      setBreezeCloudStatus(nextStatus);
    },
    [],
  );

  const handleCloseBreezeCloudDrawer = useCallback(() => {
    setBreezeCloudOpen(false);
  }, []);

  useEffect(() => {
    listProjects()
      .then((res) => {
        setProjects(res.projects);
        const savedId =
          typeof window !== 'undefined'
            ? window.localStorage.getItem('dhw:lastProjectId')
            : null;
        const matched = savedId ? res.projects.find((p) => p.id === savedId) : null;
        if (matched) {
          setProjectId(matched.id);
        } else if (res.projects[0]) {
          setProjectId(res.projects[0].id);
        }
      })
      .catch((e) => setError(formatApiError(e)))
      .finally(() => {
        projectHydratedRef.current = true;
      });
  }, []);

  useEffect(() => {
    if (!projectHydratedRef.current) return;
    if (typeof window !== 'undefined' && projectId) {
      try {
        window.localStorage.setItem('dhw:lastProjectId', projectId);
      } catch {
        // ignore storage quota errors
      }
    }
  }, [projectId]);

  useEffect(() => {
    if (!timelineDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [timelineDirty]);

  useEffect(() => {
    const seq = ++projectLoadSeqRef.current;
    // Reset project-scoped state immediately to prevent cross-project data leakage
    setDraft(null);
    setTimeline(null);
    setTimelineDirty(false);
    setNarrationInfo(null);
    setSelectedVoiceAssetId('');
    setSelectedAudioId('');
    setRefAudioAssetId('');
    setSelectedPreviewClipId(null);
    setAvatarLog('');
    setAvatarGenProgress(null);
    setRenderJob(null);
    setRenderDownloadUrl(null);
    setRenderError(null);
    if (renderPollRef.current !== null) {
      window.clearInterval(renderPollRef.current);
      renderPollRef.current = null;
    }
    setPreviewAssetId(null);
    setPreselectedAvatarImage(null);
    setUploadKind(DEFAULT_UPLOAD_KIND);
    setRetryFiles({});
    setSynthState(INITIAL_SYNTH_STATE);

    refreshAssets(projectId).catch((e) => {
      if (seq === projectLoadSeqRef.current) setError(e.message);
    });
    lastUrlRefreshAtRef.current = Date.now();

    // Auto-restore latest draft & timeline after refresh
    getLatestDraft(projectId)
      .then((res) => {
        if (seq !== projectLoadSeqRef.current) return;
        if (res.draft && res.timeline) {
          setDraft(res.draft);
          setTimeline(res.timeline);
          setTimelineDirty(false);
          const restoredHasBroll = res.timeline.clips.some((c) => c.kind !== 'avatar');
          setLayoutMode(restoredHasBroll ? 'with-broll' : 'full-avatar');
          if (res.timeline.narration?.assetId) {
            setSelectedVoiceAssetId(res.timeline.narration.assetId);
          }
        }
      })
      .catch(() => {
        // non-fatal if no draft exists yet
      });
  }, [projectId]);

  // Periodically refresh signed preview URLs so long-running desktop sessions don't hit 403
  useEffect(() => {
    const refreshSignedUrls = () => {
      lastUrlRefreshAtRef.current = Date.now();
      void refreshAssets(projectId).catch(() => {});
    };

    const timer = window.setInterval(refreshSignedUrls, 40 * 60 * 1000);
    const onVisible = () => {
      if (
        document.visibilityState === 'visible' &&
        Date.now() - lastUrlRefreshAtRef.current > 35 * 60 * 1000
      ) {
        refreshSignedUrls();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [projectId]);

  useEffect(() => {
    void getEnvDoctorCheck()
      .then(setEnvDoctorReport)
      .catch(() => {});
  }, []);

  useEffect(() => {
    const pollBreeze = () => {
      if (document.visibilityState === 'hidden') return;
      void refreshBreeze();
    };
    pollBreeze();
    const timer = setInterval(pollBreeze, 4000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refreshBreeze();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  // Zero-latency SSE telemetry subscription (800ms push, instant initial frame)
  useEffect(() => {
    const unsubscribe = subscribeSystemMetricsStream(
      (m) => setMetrics(m),
      (mode) => setMetricsMode(mode),
    );
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    return () => {
      if (synthPollRef.current !== null) {
        window.clearInterval(synthPollRef.current);
      }
      if (avatarPollRef.current !== null) {
        window.clearInterval(avatarPollRef.current);
      }
      if (avatarTimerRef.current !== null) {
        window.clearInterval(avatarTimerRef.current);
      }
    };
  }, []);

  const generatedVideoClips = useMemo(
    () =>
      (outputs?.avatarClips ?? []).filter(
        (c) =>
          c.mimeType?.startsWith('video/') ||
          /\.(mp4|webm|mov|mkv)$/i.test(c.name || c.localPath || ''),
      ),
    [outputs],
  );

  const activePreviewClip = useMemo(() => {
    if (generatedVideoClips.length === 0) return null;
    return (
      generatedVideoClips.find((c) => c.id === selectedPreviewClipId) ??
      generatedVideoClips[0]
    );
  }, [generatedVideoClips, selectedPreviewClipId]);

  const audioAssets = useMemo(
    () => assets.filter((a) => a.kind === 'audio' || a.kind === 'narration'),
    [assets],
  );

  const portraitImageAssets = useMemo(
    () =>
      assets.filter(
        (a) =>
          (a.kind === 'portrait' || a.kind === 'image') &&
          a.mimeType.startsWith('image/'),
      ),
    [assets],
  );

  // Keep Step 3 voice selection synced when Step 2 produces a new narration or uploads a recording
  useEffect(() => {
    if (narrationInfo?.narrationAssetId) {
      setSelectedVoiceAssetId(narrationInfo.narrationAssetId);
    }
  }, [narrationInfo?.narrationAssetId]);

  useEffect(() => {
    if (selectedVoiceAssetId && audioAssets.some((a) => a.id === selectedVoiceAssetId)) {
      return;
    }
    if (narrationInfo?.narrationAssetId) {
      setSelectedVoiceAssetId(narrationInfo.narrationAssetId);
      return;
    }
    if (audioAssets.length > 0) {
      setSelectedVoiceAssetId(audioAssets[0].id);
    }
  }, [audioAssets, selectedVoiceAssetId, narrationInfo?.narrationAssetId]);

  const activeAvatarProfile = useMemo(
    () =>
      avatarProfiles.find((p) => p.id === selectedAvatarProfileId) ||
      avatarProfiles.find((p) => p.isDefault) ||
      avatarProfiles[0] ||
      null,
    [avatarProfiles, selectedAvatarProfileId],
  );

  const activePortraitAsset = useMemo(() => {
    if (activeAvatarProfile) {
      const local = assets.find((a) => a.id === activeAvatarProfile.primaryImageAssetId);
      if (local) return local;
      if (activeAvatarProfile.primaryImageAssetId) {
        return {
          id: activeAvatarProfile.primaryImageAssetId,
          projectId,
          kind: 'portrait' as const,
          name: activeAvatarProfile.name,
          mimeType: 'image/png',
          storageKey: '',
          sha256: '',
          sizeBytes: 0,
          status: 'ready' as const,
          createdAt: activeAvatarProfile.updatedAt || activeAvatarProfile.createdAt,
          previewUrl: activeAvatarProfile.primaryImageUrl,
        };
      }
    }
    return portraitImageAssets[0] ?? assets.find((a) => a.kind === 'portrait') ?? null;
  }, [activeAvatarProfile, assets, portraitImageAssets, projectId]);

  const activeVoiceAsset = useMemo(() => {
    if (selectedVoiceAssetId) {
      return audioAssets.find((a) => a.id === selectedVoiceAssetId) ?? null;
    }
    if (narrationInfo?.narrationAssetId) {
      return assets.find((a) => a.id === narrationInfo.narrationAssetId) ?? null;
    }
    return null;
  }, [selectedVoiceAssetId, audioAssets, narrationInfo, assets]);

  const effectiveHeyGenModel: HeyGenAvatarModel =
    heygenModel || heygenStatus?.config.defaultModel || 'heygen-avatar-6-turbo';
  const effectiveHeyGenResolution: HeyGenResolution =
    heygenResolution || heygenStatus?.config.defaultResolution || '1080p';

  const hasBrollAssets = useMemo(
    () =>
      assets.some(
        (a) =>
          a.status === 'ready' &&
          a.id !== activePortraitAsset?.id &&
          (a.kind === 'broll' || a.kind === 'image'),
      ),
    [assets, activePortraitAsset?.id],
  );

  const step3Metrics = useMemo(() => {
    const fps = timeline?.canvas.fps || 30;
    const voiceDurSec = activeVoiceAsset?.durationMs
      ? activeVoiceAsset.durationMs / 1000
      : narrationInfo?.durationMs
        ? narrationInfo.durationMs / 1000
        : 0;

    const draftHasBroll = Boolean(
      timeline && timeline.clips.some((c) => c.kind !== 'avatar'),
    );
    const draftMatchesLayout = Boolean(
      timeline &&
        (layoutMode === 'full-avatar'
          ? !draftHasBroll
          : !hasBrollAssets || draftHasBroll),
    );
    const draftMatchesVoice = Boolean(
      timeline &&
        activeVoiceAsset &&
        timeline.narration.assetId === activeVoiceAsset.id &&
        draftMatchesLayout,
    );

    const avatarClips =
      timeline && draftMatchesVoice
        ? timeline.clips
            .map((c, idx) => ({ clip: c, idx }))
            .filter(({ clip }) => clip.kind === 'avatar')
            .map(({ clip, idx }, seq) => {
              const durationSec = Math.max(0, (clip.endFrame - clip.startFrame) / fps);
              return {
                seq: seq + 1,
                clipIndex: idx,
                startFrame: clip.startFrame,
                endFrame: clip.endFrame,
                durationSec,
                billedSec: Math.ceil(durationSec),
                tooShort: durationSec < 2,
                tooLong: durationSec > 60,
              };
            })
        : [];

    const totalVideoSec =
      timeline && draftMatchesVoice
        ? timeline.durationInFrames / fps
        : voiceDurSec;

    const avatarTotalSec =
      avatarClips.length > 0
        ? avatarClips.reduce((s, c) => s + c.durationSec, 0)
        : voiceDurSec;

    const brollTotalSec = Math.max(0, totalVideoSec - avatarTotalSec);

    // Accurate HeyGen v3 per-clip ceiling billing
    const billedSeconds =
      avatarClips.length > 0
        ? avatarClips.reduce((s, c) => s + c.billedSec, 0)
        : Math.ceil(Math.max(0, voiceDurSec));

    const isStandard = effectiveHeyGenModel === 'heygen-avatar-6';
    const is2k = effectiveHeyGenResolution === '2k';
    const creditsPerSec = isStandard ? (is2k ? 29 : 20) : is2k ? 18 : 10;
    const usdPerSec = isStandard ? (is2k ? 0.145 : 0.1) : is2k ? 0.09 : 0.05;

    const estimatedCredits = billedSeconds * creditsPerSec;
    const estimatedUsd = billedSeconds * usdPerSec;
    const walletUsd =
      typeof heygenStatus?.account?.walletBalanceUsd === 'number'
        ? heygenStatus.account.walletBalanceUsd
        : null;
    const remainingUsd = walletUsd !== null ? walletUsd - estimatedUsd : null;

    return {
      totalVideoSec,
      avatarTotalSec,
      brollTotalSec,
      avatarClips,
      billedSeconds,
      creditsPerSec,
      usdPerSec,
      estimatedCredits,
      estimatedUsd,
      walletUsd,
      remainingUsd,
      draftMatchesVoice,
      voiceDurSec,
    };
  }, [
    timeline,
    activeVoiceAsset,
    narrationInfo,
    effectiveHeyGenModel,
    effectiveHeyGenResolution,
    heygenStatus,
    layoutMode,
    hasBrollAssets,
  ]);

  const estimatedClipDurationSec = useMemo(() => {
    const raw =
      step3Metrics.avatarTotalSec > 0
        ? step3Metrics.avatarTotalSec
        : step3Metrics.totalVideoSec || 5;
    if (!Number.isFinite(raw) || raw <= 0) return 5;
    return Math.round(raw * 100) / 100;
  }, [step3Metrics.avatarTotalSec, step3Metrics.totalVideoSec]);

  const clipDurationsKey = step3Metrics.avatarClips
    .map((c) => c.durationSec.toFixed(2))
    .join(',');

  const refreshHeyGenPreflight = useCallback(async () => {
    const seq = ++preflightSeqRef.current;
    setHeygenPreflightLoading(true);
    setHeygenPreflightError(null);
    try {
      const clipDurations = clipDurationsKey
        ? clipDurationsKey.split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0)
        : undefined;
      const pf = await getHeyGenPreflight({
        durationSec: estimatedClipDurationSec,
        clipDurations: clipDurations && clipDurations.length > 0 ? clipDurations : undefined,
        model: effectiveHeyGenModel,
        resolution: effectiveHeyGenResolution,
      });
      if (seq !== preflightSeqRef.current) return;
      setHeygenPreflight(pf);
      setHeygenStatus(pf.statusSummary);
    } catch (err) {
      if (seq !== preflightSeqRef.current) return;
      setHeygenPreflightError(formatApiError(err));
      try {
        const st = await getHeyGenStatus();
        if (seq === preflightSeqRef.current) {
          setHeygenStatus(st);
        }
      } catch {
        // keep existing status if fallback status fetch fails
      }
    } finally {
      if (seq === preflightSeqRef.current) {
        setHeygenPreflightLoading(false);
      }
    }
  }, [estimatedClipDurationSec, clipDurationsKey, effectiveHeyGenModel, effectiveHeyGenResolution]);

  useEffect(() => {
    void refreshHeyGenPreflight();
  }, [refreshHeyGenPreflight, projectId, draft?.revision, avatarChannel, heygenConfigVersion]);

  const handleHeyGenStatusUpdated = useCallback((nextStatus: HeyGenStatusResponse) => {
    setHeygenStatus(nextStatus);
    setHeygenConfigVersion((v) => v + 1);
  }, []);

  const handleCloseHeyGenDrawer = useCallback(() => {
    setHeygenOpen(false);
  }, []);

  const handleBreezeAction = async (action: 'start' | 'unload' | 'stop') => {
    setError(null);
    setBusy(
      action === 'start'
        ? '正在加载 Breeze TTS 2 到 RTX 显卡...'
        : action === 'unload'
          ? '正在释放显卡显存...'
          : '正在停止 Breeze TTS 2 服务...',
    );
    try {
      const st =
        action === 'start'
          ? await startBreezeServer()
          : action === 'unload'
            ? await unloadBreezeVram()
            : await stopBreezeServer();
      setBreezeStatus(st);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(null);
    }
  };

  const handleCreateProject = async () => {
    if (
      timelineDirty &&
      !window.confirm('当前项目有未保存的字幕/时间轴改动，新建并切换项目将丢弃这些改动，确认继续吗？')
    ) {
      return;
    }
    const input = window.prompt('请输入新项目名称', `数字人项目 ${projects.length + 1}`);
    if (!input || !input.trim()) return;
    setError(null);
    setBusy('正在创建新项目...');
    try {
      const res = await createProject(input.trim());
      const listRes = await listProjects();
      setProjects(listRes.projects);
      setProjectId(res.project.id);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteAsset = async (asset: AssetWithPreview) => {
    if (!window.confirm(`确定要删除素材「${asset.name}」吗？磁盘文件也会一并清理。`)) {
      return;
    }
    setError(null);
    setBusy('正在删除素材...');
    try {
      await deleteAsset(projectId, asset.id);
      if (previewAssetId === asset.id) setPreviewAssetId(null);
      await refreshAssets(projectId);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(null);
    }
  };

  const handleGenerateDemoAssets = async () => {
    setError(null);
    setBusy('正在本机生成演示素材...');
    try {
      const created = await createDemoAssets(projectId);
      setDemoNotice(`已入库 ${created.assets.length} 个素材`);
      await refreshAssets();
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(null);
    }
  };

  const reportError = (err: unknown) => {
    setError(formatApiError(err));
    setErrorDetail(technicalApiDetail(err) ?? null);
  };

  const heygenReadyForPaidChannel = heygenConfiguredForChannel(heygenStatus?.status);
  const preflightBlocksGeneration = generationBlockedByPreflight({
    channel: avatarChannel,
    blockers: heygenPreflight?.blockers ?? [],
    heygenConfigured: heygenReadyForPaidChannel,
  });

  const handleRetryAsset = async (asset: AssetWithPreview, file?: File) => {
    const selected = file || retryFiles[asset.id];
    if (!selected) {
      setError('请重新选择同一个文件后再试。');
      setErrorDetail(null);
      return;
    }
    setError(null);
    setErrorDetail(null);
    setBusy('正在重新上传素材...');
    try {
      const uploaded = await retryAssetUpload(projectId, asset.id, selected);
      setRetryFiles((prev) => {
        const next = { ...prev };
        delete next[asset.id];
        return next;
      });
      if (uploaded.kind === 'portrait' || uploaded.kind === 'image') {
        await createAvatarProfile({
          projectId,
          name: uploaded.name.replace(/\.[^.]+$/, '') || '数字人形象',
          primaryImageAssetId: uploaded.id,
          autoConfigure: false,
          setAsDefault: true,
        });
      }
      await refreshAssets();
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setBusy('正在上传并探测素材...');
    try {
      const uploaded = await uploadAssetFile(projectId, uploadKind, file);
      setPrepExpanded(true);
      if (uploaded.kind === 'portrait' || uploaded.kind === 'image') {
        await createAvatarProfile({
          projectId,
          name: uploaded.name.replace(/\.[^.]+$/, '') || '数字人形象',
          primaryImageAssetId: uploaded.id,
          autoConfigure: false,
          setAsDefault: true,
        });
      }
      await refreshAssets();
      if (uploaded.kind === 'audio') {
        setRefAudioAssetId(uploaded.id);
        setSelectedAudioId(uploaded.id);
      }
    } catch (err) {
      if (err instanceof AssetUploadError) {
        setRetryFiles((prev) => ({ ...prev, [err.assetId]: file }));
        await refreshAssets();
      }
      reportError(err);
    } finally {
      setBusy(null);
      e.target.value = '';
    }
  };

  const handleUploadRefAudio = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setBusy('正在上传参考人声...');
    try {
      const uploaded = await uploadAssetFile(projectId, 'audio', file);
      await refreshAssets();
      setRefAudioAssetId(uploaded.id);
      setSelectedAudioId(uploaded.id);
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(null);
      e.target.value = '';
    }
  };

  const handleCreateNarration = async () => {
    setError(null);
    const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const engineLabel =
      voiceMode === 'recording'
        ? 'AUDIO_ALIGNER'
        : ttsEngine === 'breeze-local'
          ? 'BREEZE_V2_CUDA'
          : 'EDGE_NEURAL';
    const modeLabel =
      voiceMode === 'design'
        ? 'VOICE_DESIGN'
        : voiceMode === 'clone'
          ? 'VOICE_CLONE'
          : voiceMode === 'direction'
            ? 'VOICE_DIRECTION'
            : 'RECORDING_SYNC';

    if (voiceMode === 'recording') {
      setBusy('正在对齐真人录音...');
    } else if (ttsEngine === 'breeze-local') {
      setBusy('Breeze TTS 2 GPU 合成中...');
    } else {
      setBusy('Edge-TTS 神经语音合成中...');
    }

    const startedAt = Date.now();
    const effectiveCfg =
      voiceMode === 'clone' ||
      ((voiceMode === 'design' || voiceMode === 'direction') && !activeInstruction.trim())
        ? 1.0
        : cfgScale;
    setSynthState({
      active: true,
      status: 'running',
      requestId,
      engineLabel,
      modeLabel,
      stage: 'init',
      progress: 6,
      logs: [
        `INIT_CHANNEL :: req=${requestId} chars=${narrationText.trim().length} cfg=${effectiveCfg.toFixed(1)} temp=${temperature.toFixed(2)}`,
      ],
      startedAt,
      finishedAt: null,
      seed,
      cfgScale: effectiveCfg,
      temperature,
      depthTemperature,
      repetitionPenalty,
      speed,
    });

    if (synthPollRef.current !== null) {
      window.clearInterval(synthPollRef.current);
    }
    synthPollRef.current = window.setInterval(() => {
      getNarrationProgress(requestId)
        .then((p) => {
          setSynthState((prev) => {
            if (prev.requestId !== requestId || prev.status !== 'running') return prev;
            return {
              ...prev,
              stage: p.stage,
              progress: Math.max(prev.progress, p.progress),
              logs: p.logs.length > 0 ? p.logs : prev.logs,
            };
          });
        })
        .catch(() => {});
    }, 320);

    try {
      const res =
        voiceMode === 'recording'
          ? await createNarration(projectId, {
              requestId,
              audioAssetId: selectedAudioId,
              text: narrationText,
            })
          : await createNarration(projectId, {
              requestId,
              text: narrationText,
              voice: ttsEngine === 'edge-tts' ? edgeVoice : undefined,
              engine: ttsEngine,
              mode: voiceMode,
              instruction:
                voiceMode === 'design' || voiceMode === 'direction'
                  ? activeInstruction
                  : undefined,
              refAudioAssetId:
                voiceMode === 'clone' || voiceMode === 'direction'
                  ? refAudioAssetId
                  : undefined,
              refText:
                voiceMode === 'clone' || voiceMode === 'direction'
                  ? refText
                  : undefined,
              cfgScale: effectiveCfg,
              temperature,
              depthTemperature,
              topK,
              topP,
              repetitionPenalty,
              doSample,
              maxNewTokens,
              seed,
              speed,
              pacePreset,
              paragraphPauseMs,
              normalizeLoudness,
            });
      await refreshAssets();
      void refreshBreeze();
      setBusy(null);
      setNarrationInfo({
        narrationAssetId: res.narrationAssetId,
        audioUrl: res.audioUrl,
        provider: res.provider,
        inferenceMs: res.inferenceMs,
        durationMs: res.durationMs,
        captions: res.captions,
      });
      const finishedAt = Date.now();
      const totalMs = res.inferenceMs ?? finishedAt - startedAt;
      setSynthState((prev) => ({
        ...prev,
        active: false,
        status: 'completed',
        stage: 'completed',
        progress: 100,
        finishedAt,
        logs: [
          ...prev.logs.slice(-2),
          `COMMIT_ASSET :: id=${res.narrationAssetId} duration=${(res.durationMs / 1000).toFixed(2)}s`,
        ],
        summaryText: `SYNTH_OK · ${res.provider} · ${totalMs}ms · ${(res.durationMs / 1000).toFixed(2)}s WAV`,
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      setSynthState((prev) => ({
        ...prev,
        active: false,
        status: 'failed',
        stage: 'failed',
        finishedAt: Date.now(),
        logs: [...prev.logs.slice(-2), `ERR_SIGNAL :: ${msg}`],
        summaryText: `SYNTH_ABORTED :: ${msg}`,
      }));
    } finally {
      if (synthPollRef.current !== null) {
        window.clearInterval(synthPollRef.current);
        synthPollRef.current = null;
      }
      setBusy(null);
    }
  };

  const handleCloudSynthesize = async (cloudParams: CloudSynthSubmitParams) => {
    setError(null);
    const requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const isRecording = cloudParams.mode === 'recording';
    setBusy(isRecording ? '正在对齐真人录音...' : 'Breeze 云端 API 合成中...');

    const startedAt = Date.now();
    setSynthState({
      active: true,
      status: 'running',
      requestId,
      engineLabel: isRecording ? 'AUDIO_ALIGNER' : 'BREEZE_CLOUD_V1',
      modeLabel: isRecording
        ? 'RECORDING_SYNC'
        : cloudParams.mode === 'clone'
          ? 'CLOUD_CLONE'
          : cloudParams.mode === 'design'
            ? 'CLOUD_DESIGN'
            : 'CLOUD_LIBRARY',
      stage: 'init',
      progress: 8,
      logs: [
        isRecording
          ? `ALIGN_CHANNEL :: req=${requestId} asset=${cloudParams.audioAssetId || '-'}`
          : `CLOUD_API_V1 :: model=${cloudParams.modelId} voice=${cloudParams.voiceId} speed=${cloudParams.speed.toFixed(2)}x`,
      ],
      startedAt,
      finishedAt: null,
      seed: 0,
      cfgScale: cloudParams.guidanceScale,
      temperature: 0,
      depthTemperature: 0,
      repetitionPenalty: 1,
      speed: cloudParams.speed,
    });

    if (synthPollRef.current !== null) {
      window.clearInterval(synthPollRef.current);
    }
    synthPollRef.current = window.setInterval(() => {
      getNarrationProgress(requestId)
        .then((p) => {
          setSynthState((prev) => {
            if (prev.requestId !== requestId || prev.status !== 'running') return prev;
            return {
              ...prev,
              stage: p.stage,
              progress: Math.max(prev.progress, p.progress),
              logs: p.logs.length > 0 ? p.logs : prev.logs,
            };
          });
        })
        .catch(() => {});
    }, 320);

    try {
      const res = isRecording
        ? await createNarration(projectId, {
            requestId,
            audioAssetId: cloudParams.audioAssetId,
            text: narrationText,
          })
        : await createNarration(projectId, {
            requestId,
            text: narrationText,
            engine: 'breeze-api',
            cloudVoiceId: cloudParams.voiceId,
            cloudModelId: cloudParams.modelId,
            languageCode: cloudParams.languageCode,
            instruction: cloudParams.instructions,
            cfgScale: cloudParams.guidanceScale,
            speed: cloudParams.speed,
            volume: cloudParams.volume,
            useSpeakerBoost: cloudParams.useSpeakerBoost,
            withTimestamps: cloudParams.withTimestamps,
            paragraphPauseMs: cloudParams.paragraphPauseMs,
            normalizeLoudness: cloudParams.normalizeLoudness,
          });
      await refreshAssets();
      void refreshBreezeCloud();
      setNarrationInfo({
        narrationAssetId: res.narrationAssetId,
        audioUrl: res.audioUrl,
        provider: res.provider,
        inferenceMs: res.inferenceMs,
        durationMs: res.durationMs,
        captions: res.captions,
      });
      const finishedAt = Date.now();
      const totalMs = res.inferenceMs ?? finishedAt - startedAt;
      setSynthState((prev) => ({
        ...prev,
        active: false,
        status: 'completed',
        stage: 'completed',
        progress: 100,
        finishedAt,
        logs: [
          ...prev.logs.slice(-2),
          `COMMIT_ASSET :: id=${res.narrationAssetId} duration=${(res.durationMs / 1000).toFixed(2)}s`,
        ],
        summaryText: `SYNTH_OK · ${res.provider} · ${totalMs}ms · ${(res.durationMs / 1000).toFixed(2)}s WAV`,
      }));
    } catch (err) {
      const msg = formatApiError(err);
      setError(msg);
      setSynthState((prev) => ({
        ...prev,
        active: false,
        status: 'failed',
        stage: 'failed',
        finishedAt: Date.now(),
        logs: [...prev.logs.slice(-2), `ERR_SIGNAL :: ${msg}`],
        summaryText: `SYNTH_ABORTED :: ${msg}`,
      }));
    } finally {
      if (synthPollRef.current !== null) {
        window.clearInterval(synthPollRef.current);
        synthPollRef.current = null;
      }
      setBusy(null);
    }
  };

  const handleGenerateDraft = async () => {
    const voiceId = activeVoiceAsset?.id || narrationInfo?.narrationAssetId;
    if (!voiceId) {
      setError('请先在步骤 2 合成或上传口播语音，或在下方选择已有语音。');
      return;
    }
    setError(null);
    setBusy('正在生成剪辑草稿...');
    try {
      const res = await generateDraft(projectId, {
        narrationAssetId: voiceId,
        portraitAssetId: activePortraitAsset?.id,
        avatarProfileId: activeAvatarProfile?.id,
        layoutMode,
        captions:
          narrationInfo?.narrationAssetId === voiceId ? narrationInfo.captions : undefined,
      });
      setDraft(res.draft);
      setTimeline(res.timeline);
      setTimelineDirty(false);
      setAvatarLog('');
    } catch (err) {
      setError(formatApiError(err));
    } finally {
      setBusy(null);
    }
  };

  const handleGenerateAvatarClips = async () => {
    const voiceId = activeVoiceAsset?.id || narrationInfo?.narrationAssetId;
    if (!voiceId) {
      setError('请先在步骤 2 上传或合成口播语音，再生成数字人视频。');
      return;
    }
    if (!activePortraitAsset) {
      setError('请先在「数字人形象档案室」上传并同步形象照，或在步骤 1 上传人像图。');
      return;
    }

    if (preflightBlocksGeneration) {
      setError(`HeyGen 预检未通过：${heygenPreflight?.blockers[0] || '请先处理预检阻塞项'}`);
      setErrorDetail(null);
      return;
    }

    setError(null);
    setBusy('正在生成数字人口播视频...');
    const requestId = `avtgen_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const startedAt = Date.now();
    setAvatarElapsedSec(0);
    setAvatarGenProgress({
      requestId,
      stage: 'preparing',
      progress: 4,
      detail: `已绑定形象「${activeAvatarProfile?.name || activePortraitAsset.name}」与语音「${activeVoiceAsset?.name || voiceId}」，正在初始化生成任务...`,
      totalClips: Math.max(1, step3Metrics.avatarClips.length),
      completedClips: 0,
      currentClipIndex: 0,
      currentClipDurationSec: 0,
      totalAvatarDurationSec: step3Metrics.avatarTotalSec,
      billedSeconds: step3Metrics.billedSeconds,
      channel: avatarChannel,
      logs: [`绑定形象：${activeAvatarProfile?.name || activePortraitAsset.name} · 绑定语音：${activeVoiceAsset?.name || voiceId}`],
      status: 'running',
      startedAt,
      updatedAt: startedAt,
    });

    if (avatarTimerRef.current !== null) {
      window.clearInterval(avatarTimerRef.current);
      avatarTimerRef.current = null;
    }
    if (avatarPollRef.current !== null) {
      window.clearInterval(avatarPollRef.current);
      avatarPollRef.current = null;
    }

    avatarTimerRef.current = window.setInterval(() => {
      setAvatarElapsedSec((Date.now() - startedAt) / 1000);
    }, 200);

    avatarPollRef.current = window.setInterval(() => {
      void getAvatarClipsProgress(requestId)
        .then((prog) => {
          if (prog) setAvatarGenProgress(prog);
        })
        .catch(() => {});
    }, 800);

    try {
      let targetRevision = draft?.revision;
      const draftHasBroll = Boolean(
        timeline && timeline.clips.some((c) => c.kind !== 'avatar'),
      );
      const layoutMismatch = Boolean(
        timeline &&
          (layoutMode === 'full-avatar'
            ? draftHasBroll
            : hasBrollAssets && !draftHasBroll),
      );
      const needsFreshDraft =
        !draft || !timeline || timeline.narration.assetId !== voiceId || layoutMismatch;

      if (needsFreshDraft) {
        setAvatarGenProgress((prev) =>
          prev
            ? {
                ...prev,
                stage: 'drafting',
                progress: 8,
                detail:
                  layoutMode === 'full-avatar'
                    ? '正在按「全程数字人连贯口播」编排单段完整草稿...'
                    : '正在根据所选形象与步骤 2 语音自动编排剪辑草稿...',
              }
            : prev,
        );
        const draftRes = await generateDraft(projectId, {
          narrationAssetId: voiceId,
          portraitAssetId: activePortraitAsset.id,
          layoutMode,
          captions:
            narrationInfo?.narrationAssetId === voiceId ? narrationInfo.captions : undefined,
        });
        setDraft(draftRes.draft);
        setTimeline(draftRes.timeline);
        setTimelineDirty(false);
        targetRevision = draftRes.draft.revision;
      }

      const useHeyGenOptions = avatarChannel === 'auto' || avatarChannel === 'heygen-direct';
      const res = await generateAvatarClips(projectId, targetRevision!, {
        requestId,
        portraitAssetId: activePortraitAsset.id,
        performancePrompt: activeAvatarProfile?.motionPrompt || undefined,
        channel: avatarChannel,
        allowLocalFallback,
        ...(useHeyGenOptions
          ? { model: effectiveHeyGenModel, resolution: effectiveHeyGenResolution }
          : {}),
      });

      await refreshAssets();
      void refreshHeyGenPreflight();
      setDraft(res.draft);
      setTimeline(res.timeline);
      setTimelineDirty(false);
      if (res.generatedClips[0]?.assetId) {
        setSelectedPreviewClipId(res.generatedClips[0].assetId);
      }

      const channelLabel = res.channelUsed || avatarChannel;
      const outcome = describeAvatarOutcome({
        fallback: res.fallback,
        fallbackReason: res.fallbackReason,
        degraded: res.degraded,
        degradedReason: res.degradedReason,
        channelUsed: channelLabel,
        clipsGenerated: res.clipsGenerated,
      });
      const summary =
        `[${channelLabel}] ` +
        res.generatedClips
          .map(
            (c) =>
              `片段#${c.clipIndex + 1}: ${c.assetId} (${c.cached ? '缓存复用' : c.provider})`,
          )
          .join(' · ');
      setAvatarLog(outcome.tone === 'warning' ? `${outcome.title}。${outcome.detail}` : summary);

      const finalProg = await getAvatarClipsProgress(requestId);
      const finishedStatus = outcome.tone === 'warning' ? 'degraded' : 'completed';
      setAvatarGenProgress({
        ...(finalProg ?? {
          requestId,
          totalClips: res.clipsGenerated,
          completedClips: res.clipsGenerated,
          currentClipIndex: res.clipsGenerated,
          currentClipDurationSec: 0,
          totalAvatarDurationSec: step3Metrics.avatarTotalSec,
          billedSeconds: step3Metrics.billedSeconds,
          logs: [summary],
          startedAt,
        }),
        stage: finishedStatus,
        progress: 100,
        detail: outcome.detail,
        channel: channelLabel,
        status: finishedStatus,
        updatedAt: Date.now(),
      });
    } catch (err) {
      const msg = formatApiError(err);
      setError(msg);
      setErrorDetail(technicalApiDetail(err) ?? null);
      setAvatarGenProgress((prev) =>
        prev
          ? {
              ...prev,
              stage: 'failed',
              status: 'failed',
              detail: `生成失败：${msg}`,
              updatedAt: Date.now(),
            }
          : null,
      );
    } finally {
      if (avatarPollRef.current !== null) {
        window.clearInterval(avatarPollRef.current);
        avatarPollRef.current = null;
      }
      if (avatarTimerRef.current !== null) {
        window.clearInterval(avatarTimerRef.current);
        avatarTimerRef.current = null;
      }
      setBusy(null);
    }
  };

  const handleSubmitFinalRender = async () => {
    if (!draft || !timeline) return;
    setError(null);
    setRenderError(null);
    setRenderDownloadUrl(null);
    setBusy('正在提交最终成片渲染任务...');
    try {
      let targetRev = draft.revision;
      if (timelineDirty) {
        const saved = await updateDraft(projectId, draft.revision, timeline);
        setDraft(saved.draft);
        setTimeline(saved.timeline);
        setTimelineDirty(false);
        targetRev = saved.draft.revision;
      }

      const submitted = await submitRender(projectId, targetRev, true);
      setRenderJob(submitted.job);
      setBusy(null);

      if (renderPollRef.current !== null) {
        window.clearInterval(renderPollRef.current);
        renderPollRef.current = null;
      }
      const targetJobId = submitted.jobId;
      renderPollRef.current = window.setInterval(() => {
        void getJobStatus(targetJobId)
          .then(async (st) => {
            setRenderJob(st.job);
            if (st.job.status === 'succeeded') {
              if (renderPollRef.current !== null) {
                window.clearInterval(renderPollRef.current);
                renderPollRef.current = null;
              }
              try {
                const dl = await getJobDownload(targetJobId);
                setRenderDownloadUrl(dl.downloadUrl);
              } catch {
                // fallback to refreshed outputs list
              }
              void refreshOutputs(projectId).catch(() => {});
            } else if (st.job.status === 'failed') {
              if (renderPollRef.current !== null) {
                window.clearInterval(renderPollRef.current);
                renderPollRef.current = null;
              }
              setRenderError(st.job.errorMessage || '渲染任务失败，请检查 Render Worker 是否已启动');
            }
          })
          .catch(() => {});
      }, 1500);
    } catch (err) {
      const msg = formatApiError(err);
      setRenderError(msg);
      setError(msg);
      setBusy(null);
    }
  };

  const handleSaveDraftEdits = async (overwrite = false) => {
    if (!draft || !timeline) return;
    setError(null);
    setDraftConflict(null);
    setBusy(overwrite ? '正在覆盖保存新版本...' : '正在校验并保存新版本...');
    try {
      const res = await updateDraft(projectId, draft.revision, timeline, { overwrite });
      setDraft(res.draft);
      setTimeline(res.timeline);
      setTimelineDirty(false);
    } catch (err) {
      const message = formatApiError(err);
      if (err instanceof Error && /草稿版本冲突|409/.test(`${message}`)) {
        setDraftConflict(message);
      }
      setError(message);
    } finally {
      setBusy(null);
    }
  };

  const reloadLatestDraft = async () => {
    setError(null);
    setDraftConflict(null);
    try {
      const latest = await getLatestDraft(projectId);
      if (latest.draft && latest.timeline) {
        setDraft(latest.draft);
        setTimeline(latest.timeline);
        setTimelineDirty(false);
      }
    } catch (err) {
      setError(formatApiError(err));
    }
  };

  const scrollToVideoPreview = () => {
    document.getElementById('step4-video-preview')?.scrollIntoView({
      behavior: 'smooth',
      block: 'start',
    });
  };

  const insertVocalEvent = (tag: string) => {
    const el = textareaRef.current;
    if (!el) {
      setNarrationText((prev) => `${tag} ${prev}`);
      return;
    }
    const start = el.selectionStart ?? narrationText.length;
    const end = el.selectionEnd ?? narrationText.length;
    const before = narrationText.slice(0, start);
    const after = narrationText.slice(end);
    const needsLeadSpace = before.length > 0 && !/[\s，。！？；,.!?]$/.test(before);
    const needsTrailSpace = after.length === 0 || !/^\s/.test(after);
    const snippet = `${needsLeadSpace ? ' ' : ''}${tag}${needsTrailSpace ? ' ' : ''}`;
    const nextText = `${before}${snippet}${after}`;
    setNarrationText(nextText);
    const nextCaret = before.length + snippet.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const resetOfficialDefaults = () => {
    setCfgScale(OFFICIAL_BREEZE_DEFAULTS.cfgScale);
    setTemperature(OFFICIAL_BREEZE_DEFAULTS.temperature);
    setDepthTemperature(OFFICIAL_BREEZE_DEFAULTS.depthTemperature);
    setTopK(OFFICIAL_BREEZE_DEFAULTS.topK);
    setTopP(OFFICIAL_BREEZE_DEFAULTS.topP);
    setRepetitionPenalty(OFFICIAL_BREEZE_DEFAULTS.repetitionPenalty);
    setDoSample(OFFICIAL_BREEZE_DEFAULTS.doSample);
    setMaxNewTokens(OFFICIAL_BREEZE_DEFAULTS.maxNewTokens);
    setSeed(OFFICIAL_BREEZE_DEFAULTS.seed);
    setSpeed(OFFICIAL_BREEZE_DEFAULTS.speed);
    setPacePreset(OFFICIAL_BREEZE_DEFAULTS.pacePreset);
    setParagraphPauseMs(OFFICIAL_BREEZE_DEFAULTS.paragraphPauseMs);
    setNormalizeLoudness(OFFICIAL_BREEZE_DEFAULTS.normalizeLoudness);
  };

  const randomizeSeed = () => {
    setSeed(Math.floor(1 + Math.random() * 99999));
  };

  const applyOfficialExample = (ex: (typeof OFFICIAL_EXAMPLES)[number]) => {
    setVoiceMode(ex.mode);
    setTtsEngine('breeze-local');
    setDesignInstruction(ex.instruction);
    setNarrationText(ex.text);
    setCfgScale(ex.cfgScale);
    setTemperature(ex.temperature);
    setDepthTemperature(ex.depthTemperature);
    setRepetitionPenalty(ex.repetitionPenalty);
  };

  useEffect(() => {
    if (!voiceSummaryOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (voiceSummaryRef.current && !voiceSummaryRef.current.contains(e.target as Node)) {
        setVoiceSummaryOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setVoiceSummaryOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [voiceSummaryOpen]);

  useEffect(() => {
    return () => {
      if (voiceSummaryAudioRef.current) {
        voiceSummaryAudioRef.current.pause();
        voiceSummaryAudioRef.current = null;
      }
    };
  }, []);

  const currentVoiceSummary = useMemo(() => {
    if (studioWorkspaceMode === 'cloud') {
      return {
        ready: Boolean(selectedCloudVoiceMeta?.voiceId && breezeCloudStatus?.readyToGenerate),
        modeLabel: 'Breeze 云端',
        voiceName: selectedCloudVoiceMeta?.name || '未选择云端音色',
        subLabel: selectedCloudVoiceMeta?.voiceId
          ? `云端 Voice ID · ${selectedCloudVoiceMeta.voiceId}`
          : '请在下方云端音色库、音色设计或克隆中选定音色',
        detailText: breezeCloudStatus?.readyToGenerate
          ? `当前余额 ${breezeCloudStatus.balance?.balance ?? '-'} 积分 · 套餐 ${breezeCloudStatus.entitlements?.planCode ?? '-'}`
          : breezeCloudStatus?.message || '请先配置 Breeze 云端 API Key',
        previewUrl: selectedCloudVoiceMeta?.previewUrl ?? null,
      };
    }

    if (voiceMode === 'recording') {
      const rec = audioAssets.find((a) => a.id === selectedAudioId);
      return {
        ready: Boolean(rec),
        modeLabel: '真人录音',
        voiceName: rec ? rec.name : '未选择录音',
        subLabel: rec ? '直接使用上传音频作为口播' : '请在下方选择一段已上传录音',
        detailText: rec ? `音轨 ID: ${rec.id}` : '',
        previewUrl: rec?.previewUrl ?? null,
      };
    }

    if (ttsEngine === 'edge-tts') {
      const edge = EDGE_TTS_VOICES.find((v) => v.id === edgeVoice);
      return {
        ready: true,
        modeLabel: 'Edge 云端',
        voiceName: edge ? edge.label.split(' · ')[0] : edgeVoice,
        subLabel: edge ? edge.label : 'Microsoft Edge TTS',
        detailText: '快速云端语音（不含副语言标签）',
        previewUrl: null,
      };
    }

    if (voiceMode === 'design') {
      const matchedPreset = VOICE_PRESETS.find((p) => p.instruction === designInstruction);
      const trimmed = designInstruction.trim();
      return {
        ready: true,
        modeLabel: '音色设计',
        voiceName: matchedPreset ? matchedPreset.label : trimmed ? '自定义声线' : '默认无指令声线',
        subLabel: matchedPreset ? '官方精选设计预设' : trimmed ? '自然语言声线描述' : '使用默认口播模板',
        detailText: trimmed || '未填写声线描述，将使用默认模板合成。',
        previewUrl: null,
      };
    }

    const matchedSaved =
      selectedClonedVoiceMeta && selectedClonedVoiceMeta.refAssetId === refAudioAssetId
        ? selectedClonedVoiceMeta
        : null;
    const matchedAsset = audioAssets.find((a) => a.id === refAudioAssetId) ?? null;
    const baseName = matchedSaved?.name || matchedAsset?.name || '';
    const previewUrl = matchedSaved?.previewUrl || matchedAsset?.previewUrl || null;

    if (voiceMode === 'clone') {
      return {
        ready: Boolean(refAudioAssetId && refText.trim()),
        modeLabel: '声音克隆',
        voiceName: baseName || '未选择音色',
        subLabel: matchedSaved?.sceneLabel
          ? `克隆声线 · ${matchedSaved.sceneLabel}`
          : matchedAsset
            ? '自定义参考音频'
            : '请先在音色库中选择或录制音色',
        detailText: refText.trim() ? `参考逐字稿：${refText.trim()}` : '缺少参考音频逐字稿',
        previewUrl,
      };
    }

    const matchedDir = DIRECTION_PRESETS.find((p) => p.instruction === directionInstruction);
    const dirTrimmed = directionInstruction.trim();
    const styleLabel = matchedDir
      ? matchedDir.label
      : dirTrimmed
        ? '自定义导演'
        : '原声自然演绎';
    return {
      ready: Boolean(refAudioAssetId && refText.trim()),
      modeLabel: '音色导演',
      voiceName: baseName ? `${baseName} · ${styleLabel}` : '未选择音色',
      subLabel: baseName
        ? `已锁定声线「${baseName}」+ 导演控制`
        : '请先在上方选定一个克隆声线',
      detailText: dirTrimmed
        ? `导演指令：${dirTrimmed}`
        : '未设置导演指令，将按所选声线原样自然朗读。',
      previewUrl,
    };
  }, [
    audioAssets,
    designInstruction,
    directionInstruction,
    edgeVoice,
    refAudioAssetId,
    refText,
    selectedAudioId,
    selectedClonedVoiceMeta,
    selectedCloudVoiceMeta,
    studioWorkspaceMode,
    breezeCloudStatus,
    ttsEngine,
    voiceMode,
  ]);

  const handleToggleVoiceSummaryPreview = () => {
    const url = currentVoiceSummary.previewUrl;
    if (!url) return;
    if (voiceSummaryPlaying && voiceSummaryAudioRef.current) {
      voiceSummaryAudioRef.current.pause();
      setVoiceSummaryPlaying(false);
      return;
    }
    if (voiceSummaryAudioRef.current) {
      voiceSummaryAudioRef.current.pause();
    }
    const audio = new Audio(url);
    voiceSummaryAudioRef.current = audio;
    audio.onended = () => setVoiceSummaryPlaying(false);
    audio.onerror = () => setVoiceSummaryPlaying(false);
    setVoiceSummaryPlaying(true);
    void audio.play().catch(() => setVoiceSummaryPlaying(false));
  };

  // Real-time official configuration & vocal event diagnostics
  const studioDiagnostics = useMemo(() => {
    if (voiceMode === 'recording') return null;
    const text = narrationText.trim();
    const hasZhChars = /[\u4e00-\u9fff]/.test(text);
    const hasEnTags = /\((?:laughs?|sighs?|coughs?|clears throat)\)/i.test(text);
    const hasZhTags = /\[(?:笑|轻笑|大笑|叹气|咳嗽|清嗓(?:子)?)\]/.test(text);
    const hasAnyVocalTag = hasEnTags || hasZhTags;

    if (ttsEngine === 'edge-tts' && hasAnyVocalTag) {
      return {
        tone: 'warn' as const,
        message:
          '当前引擎为 Edge-TTS，不支持 [笑]/(laugh) 等副语言标签（合成时会自动清洗跳过）。如需真实笑声请切回 Breeze TTS 2 本机 GPU。',
        actionLabel: '切回 Breeze GPU',
        onAction: () => setTtsEngine('breeze-local'),
      };
    }

    if (hasZhChars && hasEnTags) {
      return {
        tone: 'warn' as const,
        message:
          '检测到中文文案中混用了英文括号标签 (laugh)/(sigh)，官方规范要求中文使用方括号 [笑]/[叹气]，否则易出现误读或笑声异常。',
        actionLabel: '一键转为中文标签',
        onAction: () =>
          setNarrationText((prev) =>
            prev
              .replace(/\(laughs?\)/gi, '[笑]')
              .replace(/\(sighs?\)/gi, '[叹气]')
              .replace(/\(coughs?\)/gi, '[咳嗽]')
              .replace(/\(clears throat\)/gi, '[清嗓]'),
          ),
      };
    }

    if (!hasZhChars && hasZhTags) {
      return {
        tone: 'warn' as const,
        message:
          '检测到英文文案中使用了中文方括号标签，官方规范要求英文使用圆括号 (laugh)/(sigh)。',
        actionLabel: '一键转为英文标签',
        onAction: () =>
          setNarrationText((prev) =>
            prev
              .replace(/\[笑\]/g, '(laugh)')
              .replace(/\[叹气\]/g, '(sigh)')
              .replace(/\[咳嗽\]/g, '(cough)')
              .replace(/\[清嗓(?:子)?\]/g, '(clears throat)'),
          ),
      };
    }

    if (ttsEngine === 'breeze-local' && voiceMode !== 'clone' && hasAnyVocalTag && cfgScale > 4.5) {
      return {
        tone: 'warn' as const,
        message:
          'CFG 引导强度超过 4.5 易导致 [笑] 等副语言声学过拟合或金属音失真；官方推荐 3.5–4.0 配合 Temp 0.90。',
        actionLabel: '调优至 CFG 3.5',
        onAction: () => {
          setCfgScale(3.5);
          setTemperature(0.9);
          setDepthTemperature(0.9);
        },
      };
    }

    if (
      ttsEngine === 'breeze-local' &&
      (voiceMode === 'design' || voiceMode === 'direction') &&
      !activeInstruction.trim()
    ) {
      return {
        tone: 'info' as const,
        message:
          voiceMode === 'direction'
            ? '导演指令为空时将完全按所选参考声线自然朗读（CFG 自动锁定为 1.0）。'
            : '音色指令为空时将使用官方无指令模板，CFG 会自动锁定为 1.0。',
      };
    }

    return null;
  }, [activeInstruction, cfgScale, narrationText, ttsEngine, voiceMode]);

  const isCfgLocked =
    voiceMode === 'clone' ||
    ((voiceMode === 'design' || voiceMode === 'direction') && !activeInstruction.trim());

  const narrationDisabledReason =
    voiceMode === 'recording' && !selectedAudioId
      ? '请先选择一段已上传的真人录音'
      : voiceMode === 'clone' && (!refAudioAssetId || !refText.trim())
        ? '请先从音色库选择一个音色，或点击「录制并克隆我的音色」新建'
        : voiceMode === 'direction' && (!refAudioAssetId || !refText.trim())
          ? '请先在上方选择你的音色，或展开自定义参考音频'
          : !narrationText.trim() && voiceMode !== 'recording'
            ? '请输入口播文案'
            : null;

  const isSynthesizing = synthState.status === 'running';

  const refreshLabel = metrics?.refreshMs
    ? `${(metrics.refreshMs / 1000).toFixed(1)}s`
    : '0.8s';

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      const target = event.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      if (isSaveShortcut(event)) {
        event.preventDefault();
        void handleSaveDraftEdits();
      }
      if (isGenerateShortcut(event) && !typing) {
        event.preventDefault();
        if (preflightBlocksGeneration || !activeVoiceAsset || !activePortraitAsset) {
          setError(
            preflightBlocksGeneration
              ? `HeyGen 预检未通过：${heygenPreflight?.blockers[0] || '请先处理预检阻塞项'}`
              : !activeVoiceAsset
                ? '请先完成口播语音，再生成数字人。'
                : '请先选择数字人形象，再生成。',
          );
          setErrorDetail(null);
          return;
        }
        if (
          paidGenerationNeedsConfirm({
            channel: avatarChannel,
            heygenConfigured: heygenReadyForPaidChannel,
          })
        ) {
          const ok = window.confirm(
            paidGenerationConfirmText({
              channel: avatarChannel,
              estimatedCredits: step3Metrics.estimatedCredits,
              estimatedUsd: step3Metrics.estimatedUsd,
            }),
          );
          if (!ok) return;
        }
        void handleGenerateAvatarClips();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <>
      <div className="ambient-canvas" aria-hidden="true">
        <div className="ambient-orb orb-a" />
        <div className="ambient-orb orb-b" />
      </div>

      <DesktopTitlebar busy={busy} />

      <div className="app-shell">
        <header className="glass-header">
          <div className="brand-group">
            <div className="brand-mark">DH</div>
            <div>
              <h1>数字人工作台 · 语音与视频创作端</h1>
              <div className="muted">Breeze TTS 2 云端优先（支持一键本地部署）+ HeyGen + MCP</div>
            </div>
          </div>

          <div className="header-right">
            <div className="header-status-group">
              <button
                type="button"
                className="glass-pill glass-pill-btn"
                data-testid={
                  !breezeStatus?.installed || breezeDeployState?.status === 'running'
                    ? 'header-deploy-local-breeze-btn'
                    : undefined
                }
                onClick={() => setBreezeDeployOpen(true)}
                title="点击查看 Breeze 本地 GPU 性能要求或管理本地部署"
              >
                <span
                  className={`dot ${
                    breezeStatus?.modelLoaded
                      ? 'online'
                      : breezeStatus?.installed && breezeStatus?.modelDownloaded
                        ? 'online'
                        : 'offline'
                  }`}
                />
                {breezeDeployState?.status === 'running'
                  ? `Breeze 部署中 ${breezeDeployState.progress}%`
                  : !breezeStatus?.installed
                    ? breezeStatus?.modelDownloaded
                      ? 'Breeze 权重已就绪（待补环境）'
                      : 'Breeze 本地未部署'
                    : breezeStatus.loading
                      ? 'Breeze 加载中...'
                      : breezeStatus.modelLoaded
                        ? `Breeze GPU 就绪 (${breezeStatus.vramUsedMb ?? 0}MB)`
                        : breezeStatus.running
                          ? 'Breeze 待命'
                          : 'Breeze 本地已部署（待预热）'}
              </button>

              <button
                type="button"
                className={`glass-pill glass-pill-btn${breezeCloudStatus?.status === 'authenticated' ? ' pill-live' : ''}`}
                data-testid="breeze-cloud-drawer-trigger"
                data-breeze-cloud-status={breezeCloudStatus?.status ?? 'unconfigured'}
                onClick={openBreezeCloudDrawer}
                title="点击管理 BreezeBlue 云端 API Key、积分余额与音色配额"
              >
                <span
                  data-testid="breeze-cloud-header-pill"
                  className="glass-pill-inner"
                >
                  <span
                    className={`dot ${breezeCloudStatus?.status === 'authenticated' ? 'online' : 'offline'}`}
                  />
                  {formatBreezeCloudHeaderPillText(breezeCloudStatus)}
                </span>
              </button>

              <button
                type="button"
                className={`glass-pill glass-pill-btn${heygenStatus?.status === 'authenticated' ? ' pill-live' : ''}`}
                data-testid="heygen-drawer-trigger"
                data-heygen-status={heygenStatus?.status ?? 'unconfigured'}
                onClick={openHeyGenDrawer}
                title="点击配置 HeyGen API Key、查看余额与 Avatar 6 计费规范"
              >
                <span
                  data-testid="heygen-header-pill"
                  className="glass-pill-inner"
                >
                  <span
                    className={`dot ${heygenStatus?.status === 'authenticated' ? 'online' : 'offline'}`}
                  />
                  {formatHeyGenHeaderPillText(heygenStatus)}
                </span>
              </button>

              {busy ? (
                <span className="glass-pill pill-busy">
                  <IconSpinner />
                  {busy}
                </span>
              ) : null}
            </div>

            <span className="header-divider" aria-hidden="true" />

            <div className="header-actions">
              <button
                type="button"
                className="btn-glass btn-sm"
                onClick={() => setEnvDoctorOpen(true)}
                title="检测本机 Node、FFmpeg、运行目录与安全密钥，支持一键安装修复"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: '7px',
                    height: '7px',
                    borderRadius: '999px',
                    background:
                      envDoctorReport?.overall === 'fail'
                        ? '#ef4444'
                        : envDoctorReport?.overall === 'warn'
                          ? '#f59e0b'
                          : '#10b981',
                  }}
                />
                {envDoctorReport && envDoctorReport.failCount > 0
                  ? `环境异常 (${envDoctorReport.failCount})`
                  : '环境体检'}
              </button>

              <button
                type="button"
                className="btn-glass btn-sm"
                onClick={() => openOutputsCenter('avatars')}
              >
                成品库 ({generatedVideoClips.length})
              </button>

              <ApplePrismAgentButton
                toolCount={13}
                running={agentRunning}
                onClick={openAgentDrawer}
              />

              {breezeStatus?.installed && !breezeStatus.modelLoaded ? (
                <button
                  type="button"
                  className="btn-glass btn-sm"
                  disabled={Boolean(busy)}
                  onClick={() => handleBreezeAction('start')}
                >
                  预热 GPU
                </button>
              ) : null}

              {breezeStatus?.modelLoaded ? (
                <button
                  type="button"
                  className="btn-glass btn-sm"
                  disabled={Boolean(busy)}
                  onClick={() => handleBreezeAction('unload')}
                >
                  释放显存
                </button>
              ) : null}

              <select
                className="glass-select select-sm"
                aria-label="选择当前项目"
                style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }}
                value={projectId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  if (
                    timelineDirty &&
                    !window.confirm('当前项目有未保存的字幕/时间轴改动，切换项目将丢弃这些改动，确认切换吗？')
                  ) {
                    return;
                  }
                  setProjectId(nextId);
                }}
              >
                {projects.map((p) => {
                  const isDup = projects.filter((x) => x.name === p.name).length > 1;
                  const shortName = p.name.length > 36 ? `${p.name.slice(0, 36)}…` : p.name;
                  return (
                    <option key={p.id} value={p.id} title={p.name}>
                      {isDup ? `${shortName} (${p.id.slice(-6)})` : shortName}
                    </option>
                  );
                })}
              </select>

              <button
                type="button"
                className="btn-glass btn-sm"
                disabled={Boolean(busy)}
                onClick={handleCreateProject}
                title="新建一个独立的数字人视频项目"
              >
                + 新建
              </button>
            </div>
          </div>
        </header>

        <nav className="workflow-stepper" aria-label="创作流程导航">
          <button
            type="button"
            className={`stepper-item${activePortraitAsset ? ' is-done' : ''}`}
            onClick={() => scrollToStep('step-prep', true)}
          >
            <span className="stepper-num">1</span>
            <span>形象与素材</span>
            <span className="stepper-meta">
              {activeAvatarProfile?.name || (activePortraitAsset ? '已就绪' : '待上传')}
            </span>
          </button>
          <button
            type="button"
            className={`stepper-item${activeVoiceAsset ? ' is-done' : ''}`}
            onClick={() => scrollToStep('step-voice')}
          >
            <span className="stepper-num">2</span>
            <span>语音配音</span>
            <span className="stepper-meta">
              {studioWorkspaceMode === 'cloud' ? '云端' : '本机'}
            </span>
          </button>
          <button
            type="button"
            className={`stepper-item${draft ? ' is-done' : ''}`}
            onClick={() => scrollToStep('step-avatar')}
          >
            <span className="stepper-num">3</span>
            <span>视频生成</span>
            <span className="stepper-meta">
              {generatedVideoClips.length > 0 ? `${generatedVideoClips.length} 条` : '待生成'}
            </span>
          </button>
          <button
            type="button"
            className={`stepper-item${activePreviewClip ? ' is-done' : ''}`}
            onClick={() => scrollToStep('step-delivery')}
          >
            <span className="stepper-num">4</span>
            <span>成品交付</span>
            <span className="stepper-meta">
              {activePreviewClip ? '可下载' : '等待成片'}
            </span>
          </button>
        </nav>

        <main className="workspace-grid">
          <div className="main-column">
            {error ? (
              <div
                className="glass-card error-banner"
                role="alert"
                data-testid="global-error-banner"
              >
                <span>错误：{error}</span>
                {errorDetail ? (
                  <details className="error-tech-detail">
                    <summary>技术详情</summary>
                    <pre>{errorDetail}</pre>
                  </details>
                ) : null}
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    setError(null);
                    setErrorDetail(null);
                  }}
                >
                  关闭
                </button>
              </div>
            ) : null}
            {demoNotice ? (
              <div className="glass-card" role="status" data-testid="demo-assets-notice">
                {demoNotice}
              </div>
            ) : null}
            {!onboardingDismissed ? (
              <div className="glass-card" data-testid="onboarding-banner">
                <strong>第一次使用可以按这四步走：</strong>
                <span> 1 上传形象图（会自动建成数字人形象） · 2 合成口播 · 3 生成数字人 · 4 导出成片。快捷键：Ctrl/Cmd+S 保存草稿，Ctrl/Cmd+Enter 生成。</span>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    window.localStorage.setItem('dhw:onboardingDismissed', '1');
                    setOnboardingDismissed(true);
                  }}
                >
                  知道了
                </button>
              </div>
            ) : null}

            {/* Prep Summary Bar (Keeps Step 2 above the fold once avatar/assets exist) */}
            <div id="step-prep" className="prep-collapse-bar glass-card">
              <div className="prep-collapse-left">
                <span className="step-num">1</span>
                {activePortraitAsset?.previewUrl ? (
                  <img
                    className="prep-avatar-mini"
                    src={activePortraitAsset.previewUrl}
                    alt={activeAvatarProfile?.name || activePortraitAsset.name}
                  />
                ) : null}
                <div className="prep-collapse-text">
                  <strong>
                    形象与素材管理
                    {activeAvatarProfile ? ` · 当前默认：${activeAvatarProfile.name}` : ''}
                  </strong>
                  <span className="muted">
                    形象档案 {avatarProfiles.length} 个 · 原始素材 {sourceAssetsCount} 项 · 生成产物 {generatedAssetsCount} 项
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="btn-glass btn-sm"
                data-testid="toggle-prep-panel"
                aria-expanded={prepExpanded}
                onClick={() => setPrepExpanded((v) => !v)}
              >
                {prepExpanded ? '收起形象与素材' : '展开管理形象与素材'}
              </button>
            </div>

            {prepExpanded ? (
              <>
            {/* Avatar Profile Studio (Local Archive + Agent Auto-Configure) */}
            <AvatarStudioPanel
              projectId={projectId}
              heygenLoggedIn={Boolean(heygenStatus?.loggedIn)}
              audioAssets={audioAssets}
              preselectedImageAsset={preselectedAvatarImage}
              onClearPreselected={() => setPreselectedAvatarImage(null)}
              onAssetsChanged={() => refreshAssets(projectId)}
              onProfilesChanged={handleProfilesChanged}
              onProfileActivated={handleAvatarProfileActivated}
              onUseVoiceForClone={handleUseAvatarVoiceForClone}
              onOpenHeyGenDrawer={openHeyGenDrawer}
            />

            {/* Step 1: Asset Preparation */}
            <section className="glass-card">
              <div className="card-head">
                <h2>
                  <span className="step-num">1</span>
                  准备素材（形象图 / 录屏 / 配乐 / 参考人声）
                </h2>
                <div className="card-head-meta">
                  <span className="muted">
                    原始 {sourceAssetsCount} · 生成产物 {generatedAssetsCount}
                  </span>
                  {filteredAssets.length > 8 ? (
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => setAssetsExpanded((v) => !v)}
                    >
                      {assetsExpanded ? '收起列表' : `展开全部 (${filteredAssets.length})`}
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="toolbar-split">
                <div className="control-group">
                  <select
                    className="glass-select"
                    aria-label="上传素材类型"
                    value={uploadKind}
                    onChange={(e) => setUploadKind(e.target.value as AssetKind)}
                  >
                    <option value="portrait">竖屏形象图或视频</option>
                    <option value="broll">录屏或产品演示</option>
                    <option value="image">图片素材</option>
                    <option value="audio">人声或参考音频</option>
                    <option value="music">背景配乐</option>
                  </select>
                  <label className="btn-glow file-label">
                    <IconUpload />
                    上传本地素材
                    <input type="file" onChange={handleUpload} />
                  </label>
                </div>

                <div className="toolbar-right">
                  <div className="asset-filter-tabs" role="tablist" aria-label="素材分类筛选">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={assetFilter === 'source'}
                      className={assetFilter === 'source' ? 'active' : ''}
                      onClick={() => setAssetFilter('source')}
                    >
                      原始素材 ({sourceAssetsCount})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={assetFilter === 'generated'}
                      className={assetFilter === 'generated' ? 'active' : ''}
                      onClick={() => setAssetFilter('generated')}
                    >
                      生成产物 ({generatedAssetsCount})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={assetFilter === 'all'}
                      className={assetFilter === 'all' ? 'active' : ''}
                      onClick={() => setAssetFilter('all')}
                    >
                      全部 ({assets.length})
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn-glass"
                    disabled={Boolean(busy)}
                    onClick={handleGenerateDemoAssets}
                  >
                    <IconSpark />
                    一键生成演示素材
                  </button>
                </div>
              </div>

              {/* Inline Media Preview Dock */}
              {previewAsset ? (
                <div className="asset-preview-dock" role="region" aria-label="素材预览器">
                  <div className="asset-preview-stage">
                    {previewAsset.previewUrl && previewAsset.mimeType.startsWith('image/') ? (
                      <img src={previewAsset.previewUrl} alt={previewAsset.name} />
                    ) : previewAsset.previewUrl && previewAsset.mimeType.startsWith('video/') ? (
                      <video
                        key={previewAsset.id}
                        src={previewAsset.previewUrl}
                        controls
                        playsInline
                      />
                    ) : previewAsset.previewUrl && previewAsset.mimeType.startsWith('audio/') ? (
                      <div className="asset-preview-audio-box">
                        <div className="asset-preview-audio-label">
                          {ASSET_KIND_LABELS[previewAsset.kind]} · {previewAsset.name}
                        </div>
                        <audio key={previewAsset.id} src={previewAsset.previewUrl} controls />
                      </div>
                    ) : (
                      <div className="muted">暂不支持此格式的在线预览</div>
                    )}
                  </div>

                  <div className="asset-preview-info">
                    <div className="asset-preview-head">
                      <strong title={previewAsset.name}>{previewAsset.name}</strong>
                      <span className="asset-kind-tag">
                        {ASSET_KIND_LABELS[previewAsset.kind]}
                      </span>
                    </div>
                    <div className="asset-preview-meta">
                      <span>ID: <code>{previewAsset.id}</code></span>
                      <span>类型：{previewAsset.mimeType}</span>
                      {previewAsset.width && previewAsset.height ? (
                        <span>分辨率：{previewAsset.width}×{previewAsset.height}</span>
                      ) : null}
                      {previewAsset.durationMs ? (
                        <span>时长：{(previewAsset.durationMs / 1000).toFixed(2)} 秒</span>
                      ) : null}
                      {previewAsset.sizeBytes ? (
                        <span>大小：{(previewAsset.sizeBytes / 1024 / 1024).toFixed(2)} MB</span>
                      ) : null}
                    </div>
                    <div className="asset-preview-actions">
                      {previewAsset.mimeType.startsWith('image/') ? (
                        <button
                          type="button"
                          className="btn-glow btn-sm"
                          onClick={() => setPreselectedAvatarImage(previewAsset)}
                        >
                          用此图新建数字人形象
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn-glass btn-sm"
                        onClick={() => {
                          void navigator.clipboard?.writeText(previewAsset.id);
                          setCopiedAssetId(previewAsset.id);
                          setTimeout(() => setCopiedAssetId(null), 1500);
                        }}
                      >
                        {copiedAssetId === previewAsset.id ? '已复制编号' : '复制素材编号'}
                      </button>
                      {previewAsset.previewUrl ? (
                        <a
                          className="btn-ghost btn-sm"
                          href={previewAsset.previewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          新标签页打开 ↗
                        </a>
                      ) : null}
                      <button
                        type="button"
                        className="btn-ghost btn-sm danger-text"
                        disabled={Boolean(busy)}
                        onClick={() => handleDeleteAsset(previewAsset)}
                      >
                        删除素材
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={() => setPreviewAssetId(null)}
                      >
                        关闭预览
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {assets.some((asset) => asset.status === 'pending' || asset.status === 'failed') ? (
                <div className="diag-strip" data-testid="stale-assets">
                  {assets
                    .filter((asset) => asset.status === 'pending' || asset.status === 'failed')
                    .map((asset) => (
                      <div key={asset.id} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <span>
                          {asset.name} · {asset.status === 'pending' ? '上传未完成' : '入库失败'}
                        </span>
                        {asset.status === 'failed' ? (
                          retryFiles[asset.id] ? (
                            <button
                              type="button"
                              className="btn-glow btn-xs"
                              data-testid="retry-asset-upload"
                              disabled={Boolean(busy)}
                              onClick={() => void handleRetryAsset(asset)}
                            >
                              重试
                            </button>
                          ) : (
                            <label className="btn-glow btn-xs" data-testid="retry-asset-upload">
                              重试
                              <input
                                type="file"
                                hidden
                                onChange={(event) => {
                                  const picked = event.target.files?.[0];
                                  event.target.value = '';
                                  if (picked) void handleRetryAsset(asset, picked);
                                }}
                              />
                            </label>
                          )
                        ) : null}
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          onClick={() => handleDeleteAsset(asset)}
                        >
                          清理
                        </button>
                      </div>
                    ))}
                </div>
              ) : null}
              <div className={`asset-grid-wrap ${assetsExpanded ? 'expanded' : ''}`}>
                {filteredAssets.length === 0 ? (
                  <div className="avatar-empty-state">
                    <span>
                      {assetFilter === 'source'
                        ? '当前还没有上传原始素材（形象图 / 录屏 / 配乐）。可点击上方「上传本地素材」或切换至「生成产物」查看历史合成文件。'
                        : '该分类下暂无素材。'}
                    </span>
                  </div>
                ) : (
                  <div className="asset-grid">
                    {filteredAssets.map((a) => {
                      const isSelected = previewAssetId === a.id;
                      const isImage = a.mimeType.startsWith('image/');
                      const isVideo = a.mimeType.startsWith('video/');
                      const isAudio = a.mimeType.startsWith('audio/');
                      return (
                        <button
                          key={a.id}
                          type="button"
                          className={`asset-tile ${isSelected ? 'selected' : ''}`}
                          onClick={() => setPreviewAssetId(isSelected ? null : a.id)}
                          title="点击预览素材内容"
                        >
                          <div className="asset-tile-thumb">
                            {isImage && a.previewUrl ? (
                              <img src={a.previewUrl} alt={a.name} loading="lazy" />
                            ) : isVideo && a.previewUrl ? (
                              <video src={a.previewUrl} muted preload="none" playsInline />
                            ) : isAudio ? (
                              <div className="asset-tile-audio-glyph" aria-hidden="true">
                                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                                  <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" />
                                </svg>
                              </div>
                            ) : (
                              <div className="asset-tile-audio-glyph" aria-hidden="true">FILE</div>
                            )}
                            {a.durationMs ? (
                              <span className="asset-thumb-dur">
                                {(a.durationMs / 1000).toFixed(1)}s
                              </span>
                            ) : null}
                          </div>

                          <div className="asset-tile-body">
                            <div className="asset-tile-head">
                              <div className="name" title={a.name}>
                                {a.name}
                              </div>
                              <span
                                className={`asset-kind-tag ${GENERATED_ASSET_KINDS.has(a.kind) ? 'is-generated' : ''}`}
                              >
                                {ASSET_KIND_LABELS[a.kind] || a.kind}
                              </span>
                            </div>
                            <div className="muted">
                              {a.width && a.height ? `${a.width}×${a.height}` : a.mimeType}
                              {a.durationMs ? ` · ${(a.durationMs / 1000).toFixed(1)}s` : ''}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
              </>
            ) : null}

            {/* Step 2: Breeze TTS 2 Voice Studio (Dual Workbench: Local GPU vs Breeze Cloud API) */}
            <section id="step-voice" className="glass-card">
              <div className="card-head">
                <h2>
                  <span className="step-num">2</span>
                  Breeze TTS 2 语音工作室
                </h2>
                <div className="card-head-meta">
                  <div
                    className="step2-workspace-switcher"
                    data-testid="step2-workspace-switcher"
                    role="tablist"
                    aria-label="切换步骤二语音工作台模式"
                  >
                    <button
                      type="button"
                      role="tab"
                      data-testid="step2-switch-cloud"
                      aria-selected={studioWorkspaceMode === 'cloud'}
                      className={`step2-switch-btn ${studioWorkspaceMode === 'cloud' ? 'active is-cloud' : ''}`}
                      onClick={() => handleSelectStudioWorkspaceMode('cloud')}
                    >
                      <span
                        className={`dot ${breezeCloudStatus?.readyToGenerate ? 'online' : 'offline'}`}
                      />
                      Breeze 云端工作台（默认 · 免独显）
                    </button>
                    <button
                      type="button"
                      role="tab"
                      data-testid="step2-switch-local"
                      aria-selected={studioWorkspaceMode === 'local'}
                      className={`step2-switch-btn ${studioWorkspaceMode === 'local' ? 'active' : ''}`}
                      onClick={() => handleSelectStudioWorkspaceMode('local')}
                    >
                      <span
                        className={`dot ${breezeStatus?.modelLoaded ? 'online' : 'offline'}`}
                      />
                      本机 GPU 工作台
                    </button>
                  </div>

                  <button
                    type="button"
                    className="btn-glass btn-sm"
                    data-testid="step2-deploy-local-breeze-btn"
                    onClick={() => setBreezeDeployOpen(true)}
                    title="下载部署 Breeze TTS 2 到本机 GPU（下载前先核对显卡与磁盘要求）"
                  >
                    {breezeDeployState?.status === 'running'
                      ? `本地部署中 ${breezeDeployState.progress}%`
                      : breezeStatus?.installed
                        ? '本地部署管理'
                        : '部署到本地'}
                  </button>

                  <div className="active-voice-wrap" ref={voiceSummaryRef}>
                    <button
                      type="button"
                      className={`active-voice-btn ${currentVoiceSummary.ready ? 'is-ready' : 'is-warn'} ${voiceSummaryOpen ? 'is-open' : ''}`}
                      data-testid="active-voice-button"
                      aria-expanded={voiceSummaryOpen}
                      onClick={() => setVoiceSummaryOpen((prev) => !prev)}
                      title="点击查看当前最终生效的音色与模式详情"
                    >
                      <span
                        className={`active-voice-dot ${currentVoiceSummary.ready ? 'online' : 'offline'}`}
                        aria-hidden="true"
                      />
                      <span className="active-voice-kicker">当前音色</span>
                      <span className="active-voice-name">{currentVoiceSummary.voiceName}</span>
                      <span className="active-voice-mode-tag">{currentVoiceSummary.modeLabel}</span>
                      <svg
                        className="active-voice-caret"
                        width="11"
                        height="11"
                        viewBox="0 0 12 12"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M3 4.5l3 3 3-3"
                          stroke="currentColor"
                          strokeWidth="1.4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>

                    {voiceSummaryOpen ? (
                      <div className="active-voice-popover" role="dialog" aria-label="当前生效音色详情">
                        <div className="active-voice-popover-head">
                          <div>
                            <div className="active-voice-popover-title">
                              {currentVoiceSummary.voiceName}
                            </div>
                            <div className="active-voice-popover-sub">
                              {currentVoiceSummary.subLabel}
                            </div>
                          </div>
                          <span className="active-voice-mode-tag">
                            {currentVoiceSummary.modeLabel}
                          </span>
                        </div>

                        {currentVoiceSummary.detailText ? (
                          <div className="active-voice-popover-detail">
                            {currentVoiceSummary.detailText}
                          </div>
                        ) : null}

                        <div className="active-voice-popover-actions">
                          {currentVoiceSummary.previewUrl ? (
                            <button
                              type="button"
                              className="btn-glass btn-sm"
                              onClick={handleToggleVoiceSummaryPreview}
                            >
                              {voiceSummaryPlaying ? '暂停试听' : '试听当前音色'}
                            </button>
                          ) : null}
                          {studioWorkspaceMode === 'cloud' ? (
                            <button
                              type="button"
                              className="btn-glass btn-sm"
                              onClick={() => {
                                setVoiceSummaryOpen(false);
                                setBreezeCloudOpen(true);
                              }}
                            >
                              Breeze 云端账号与配额
                            </button>
                          ) : (
                            <div className="active-voice-mode-switch">
                              {(
                                [
                                  ['design', '设计'],
                                  ['clone', '克隆'],
                                  ['direction', '导演'],
                                  ['recording', '录音'],
                                ] as const
                              ).map(([mKey, mLabel]) => (
                                <button
                                  key={mKey}
                                  type="button"
                                  className={`active-voice-mini-tab ${voiceMode === mKey ? 'active' : ''}`}
                                  onClick={() => {
                                    setVoiceMode(mKey);
                                    setVoiceSummaryOpen(false);
                                  }}
                                >
                                  {mLabel}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {narrationInfo ? (
                    <span className="glass-pill">
                      {narrationInfo.provider}
                      {narrationInfo.inferenceMs ? ` · ${narrationInfo.inferenceMs}ms` : ''}
                    </span>
                  ) : null}
                </div>
              </div>

              {studioWorkspaceMode === 'cloud' ? (
                <BreezeCloudStudio
                  projectId={projectId}
                  cloudStatus={breezeCloudStatus}
                  audioAssets={audioAssets}
                  avatarProfiles={avatarProfiles}
                  activeAvatarProfile={activeAvatarProfile}
                  narrationText={narrationText}
                  onChangeNarrationText={setNarrationText}
                  selectedAudioId={selectedAudioId}
                  onChangeSelectedAudioId={setSelectedAudioId}
                  refAudioAssetId={refAudioAssetId}
                  onSelectRef={(assetId, text) => {
                    setRefAudioAssetId(assetId);
                    setRefText(text);
                  }}
                  onClearRef={() => {
                    setRefAudioAssetId('');
                    setRefText('');
                  }}
                  onAssetsChanged={() => refreshAssets(projectId)}
                  onProfileUpdated={(updated) => {
                    handleAvatarProfileActivated(updated);
                    void refreshAssets(projectId);
                  }}
                  onActiveVoiceMetaChange={setSelectedClonedVoiceMeta}
                  onOpenCloudDrawer={openBreezeCloudDrawer}
                  onRefreshCloudStatus={refreshBreezeCloud}
                  busy={busy}
                  isSynthesizing={isSynthesizing}
                  onSynthesize={handleCloudSynthesize}
                  onSelectedCloudVoiceChange={setSelectedCloudVoiceMeta}
                />
              ) : (
                <>
              {!breezeStatus?.installed ? (
                <div className="breeze-local-empty-banner" data-testid="breeze-local-not-installed">
                  <div className="breeze-local-empty-copy">
                    <strong>本机尚未部署 Breeze TTS 2 GPU 模型</strong>
                    <div className="muted">
                      工作台默认推荐使用 <strong>Breeze 云端</strong>（免独显、开箱即用）。若本机具备 12 GB+ NVIDIA 显卡且需要离线非商用部署，可点击右侧按钮核对性能要求后一键下载安装。
                    </div>
                  </div>
                  <div className="breeze-local-empty-actions">
                    <button
                      type="button"
                      className="btn-glow btn-sm"
                      data-testid="local-panel-deploy-breeze-btn"
                      onClick={() => setBreezeDeployOpen(true)}
                    >
                      {breezeDeployState?.status === 'running'
                        ? `查看部署进度 (${breezeDeployState.progress}%)`
                        : '一键部署 Breeze 到本地'}
                    </button>
                    <button
                      type="button"
                      className="btn-glass btn-sm"
                      onClick={() => handleSelectStudioWorkspaceMode('cloud')}
                    >
                      切回 Breeze 云端
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="glass-tabs" role="tablist" aria-label="语音合成模式">
                {(
                  [
                    ['design', '音色设计 (Design)'],
                    ['clone', '声音克隆 (Clone)'],
                    ['direction', '音色导演 (Direction)'],
                    ['recording', '真人录音直用'],
                  ] as const
                ).map(([modeKey, label]) => (
                  <button
                    key={modeKey}
                    type="button"
                    role="tab"
                    aria-selected={voiceMode === modeKey}
                    className={`glass-tab ${voiceMode === modeKey ? 'active' : ''}`}
                    onClick={() => setVoiceMode(modeKey)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {voiceMode === 'clone' ? (
                <KaikouCloneWizard
                  variant="clone"
                  engine="breeze-local"
                  projectId={projectId}
                  audioAssets={audioAssets}
                  avatarProfiles={avatarProfiles}
                  activeAvatarProfile={activeAvatarProfile}
                  selectedRefAssetId={refAudioAssetId}
                  onSelectRef={(assetId, text) => {
                    setRefAudioAssetId(assetId);
                    setRefText(text);
                  }}
                  onClearRef={() => {
                    setRefAudioAssetId('');
                    setRefText('');
                  }}
                  onAssetsChanged={() => refreshAssets(projectId)}
                  onProfileUpdated={(updated) => {
                    handleAvatarProfileActivated(updated);
                    void refreshAssets(projectId);
                  }}
                  onActiveVoiceMetaChange={setSelectedClonedVoiceMeta}
                />
              ) : null}

              {voiceMode === 'direction' ? (
                <>
                  <KaikouCloneWizard
                    variant="direction"
                    engine="breeze-local"
                    projectId={projectId}
                    audioAssets={audioAssets}
                    avatarProfiles={avatarProfiles}
                    activeAvatarProfile={activeAvatarProfile}
                    selectedRefAssetId={refAudioAssetId}
                    onSelectRef={(assetId, text) => {
                      setRefAudioAssetId(assetId);
                      setRefText(text);
                    }}
                    onClearRef={() => {
                      setRefAudioAssetId('');
                      setRefText('');
                    }}
                    onAssetsChanged={() => refreshAssets(projectId)}
                    onProfileUpdated={(updated) => {
                      handleAvatarProfileActivated(updated);
                      void refreshAssets(projectId);
                    }}
                    onActiveVoiceMetaChange={setSelectedClonedVoiceMeta}
                  />

                  <div className="studio-block direction-block">
                    <div className="field-head">
                      <span className="field-label">
                        演绎与情绪导演
                        <span className="muted" style={{ marginLeft: 8, fontWeight: 500 }}>
                          保持上方已选声线不变，仅控制情绪、语速与风格
                        </span>
                      </span>
                      {directionInstruction.trim() ? (
                        <button
                          type="button"
                          className="btn-link-subtle"
                          onClick={() => setDirectionInstruction('')}
                        >
                          清空（原声朗读）
                        </button>
                      ) : (
                        <span className="muted">当前：原声自然朗读</span>
                      )}
                    </div>
                    <div className="preset-grid">
                      {DIRECTION_PRESETS.map((p) => {
                        const isActive = directionInstruction === p.instruction;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            className={`preset-chip ${isActive ? 'active' : ''}`}
                            onClick={() => {
                              if (isActive) {
                                setDirectionInstruction('');
                              } else {
                                setDirectionInstruction(p.instruction);
                                setCfgScale(p.params.cfgScale);
                                setTemperature(p.params.temperature);
                                setDepthTemperature(p.params.depthTemperature);
                                setRepetitionPenalty(p.params.repetitionPenalty);
                              }
                            }}
                          >
                            {p.label}
                          </button>
                        );
                      })}
                    </div>
                    <input
                      className="glass-input"
                      style={{ width: '100%' }}
                      value={directionInstruction}
                      onChange={(e) => setDirectionInstruction(e.target.value)}
                      placeholder="输入情绪、语速或演绎方式（如：语速稍快、带轻松笑意；留空则按所选声线原样朗读）..."
                    />
                  </div>

                  <details className="custom-ref-disclosure">
                    <summary className="custom-ref-summary">
                      <span className="custom-ref-summary-label">
                        高级：手动覆盖参考音频与逐字稿
                      </span>
                      <span className="muted">
                        {refAudioAssetId ? '已绑定参考音轨' : '未选择'}
                      </span>
                    </summary>
                    <div className="param-grid clone-grid custom-ref-body">
                      <div className="param-cell">
                        <span>参考人声音频（3–10秒清晰人声）</span>
                        <div className="row" style={{ flexWrap: 'nowrap' }}>
                          <select
                            className="glass-select"
                            style={{ flex: 1, minWidth: 0 }}
                            value={refAudioAssetId}
                            onChange={(e) => setRefAudioAssetId(e.target.value)}
                          >
                            <option value="">选择参考音频...</option>
                            {audioAssets.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name} ({a.id})
                              </option>
                            ))}
                          </select>
                          <label className="btn-glass file-label">
                            <IconUpload />
                            上传参考音频
                            <input type="file" accept="audio/*" onChange={handleUploadRefAudio} />
                          </label>
                        </div>
                      </div>
                      <div className="param-cell">
                        <span>参考音频逐字稿（必填）</span>
                        <input
                          className="glass-input"
                          value={refText}
                          onChange={(e) => setRefText(e.target.value)}
                          placeholder="输入参考音频里说的话..."
                        />
                      </div>
                    </div>
                  </details>
                </>
              ) : null}

              {voiceMode === 'design' && (
                <div className="studio-block">
                  <div className="example-strip">
                    <span className="field-label">官方标准示例</span>
                    <div className="example-buttons">
                      {OFFICIAL_EXAMPLES.map((ex) => (
                        <button
                          key={ex.id}
                          type="button"
                          className="example-btn"
                          onClick={() => applyOfficialExample(ex)}
                        >
                          {ex.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="field-head">
                    <span className="field-label">精选音色预设（自动匹配官方推荐采样参数）</span>
                    <span className="muted">指令语言需与口播文案一致</span>
                  </div>
                  <div className="preset-grid">
                    {VOICE_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`preset-chip ${designInstruction === p.instruction ? 'active' : ''}`}
                        onClick={() => {
                          setDesignInstruction(p.instruction);
                          setCfgScale(p.params.cfgScale);
                          setTemperature(p.params.temperature);
                          setDepthTemperature(p.params.depthTemperature);
                          setRepetitionPenalty(p.params.repetitionPenalty);
                        }}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <input
                    className="glass-input"
                    style={{ width: '100%' }}
                    value={designInstruction}
                    onChange={(e) => setDesignInstruction(e.target.value)}
                    placeholder="自然语言音色/情绪/语速指令（官方推荐与正文同语种）..."
                  />
                </div>
              )}

              {voiceMode === 'recording' ? (
                <div className="studio-block">
                  <div className="field-head">
                    <span className="field-label">选择已上传真人录音</span>
                  </div>
                  <select
                    className="glass-select"
                    style={{ width: '100%' }}
                    value={selectedAudioId}
                    onChange={(e) => setSelectedAudioId(e.target.value)}
                  >
                    <option value="">选择已上传真人录音...</option>
                    {audioAssets.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({a.id})
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}

              <div className="script-composer">
                <div className="script-toolbar">
                  <span className="field-label">
                    口播文案 <span className="muted">({narrationText.trim().length} 字 · 光标处插入标签)</span>
                  </span>
                  {voiceMode !== 'recording' ? (
                    <div className="event-chip-group" aria-label="插入副语言事件标签">
                      {VOCAL_EVENTS_ZH.map((ev) => (
                        <button
                          key={ev.value}
                          type="button"
                          className="event-tag"
                          onClick={() => insertVocalEvent(ev.value)}
                          title={ev.title}
                        >
                          + {ev.label}
                        </button>
                      ))}
                      <span className="event-group-divider" aria-hidden="true" />
                      {showEnVocalTags ? (
                        <>
                          {VOCAL_EVENTS_EN.map((ev) => (
                            <button
                              key={ev.value}
                              type="button"
                              className="event-tag lang-en"
                              onClick={() => insertVocalEvent(ev.value)}
                              title={ev.title}
                            >
                              + {ev.label}
                            </button>
                          ))}
                          <span className="event-group-divider" aria-hidden="true" />
                        </>
                      ) : null}
                      <button
                        type="button"
                        className="event-tag lang-toggle"
                        onClick={() => setShowEnVocalTags((v) => !v)}
                        title="切换显示英文副语言标签"
                      >
                        {showEnVocalTags ? '隐藏 EN' : '+ EN 标签'}
                      </button>
                      <span className="event-group-divider" aria-hidden="true" />
                      {PAUSE_TAGS.map((pt) => (
                        <button
                          key={pt.value}
                          type="button"
                          className="event-tag tag-pause"
                          onClick={() => insertVocalEvent(pt.value)}
                          title={pt.title}
                        >
                          + {pt.label}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <span className="muted">用于按录音时长自动切分字幕</span>
                  )}
                </div>
                <textarea
                  ref={textareaRef}
                  className="glass-textarea"
                  value={narrationText}
                  onChange={(e) => setNarrationText(e.target.value)}
                  placeholder="输入口播文案（中文副语言用 [笑]/[叹气]，英文用 (laugh)/(sigh)，官方建议置于句首或自然停顿处）"
                />
              </div>

              {studioDiagnostics ? (
                <div
                  className={`diag-strip ${studioDiagnostics.tone === 'info' ? 'diag-info' : ''}`}
                  role="status"
                >
                  <span>{studioDiagnostics.message}</span>
                  {'actionLabel' in studioDiagnostics && studioDiagnostics.actionLabel ? (
                    <div className="diag-actions">
                      <button
                        type="button"
                        className="btn-glass btn-sm"
                        onClick={studioDiagnostics.onAction}
                      >
                        {studioDiagnostics.actionLabel}
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {voiceMode !== 'recording' && (
                <>
                  <div className="rhythm-dock" aria-label="语速与停顿节奏控制">
                    <div className="param-cell">
                      <div className="param-cell-head">
                        <span>AI 语义语速</span>
                        <span className="muted">
                          {ttsEngine === 'breeze-local' ? '原生演绎' : '仅 Breeze'}
                        </span>
                      </div>
                      <div className="pace-segment" role="group" aria-label="AI 语义语速档位">
                        {PACE_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={ttsEngine !== 'breeze-local'}
                            className={pacePreset === opt.id ? 'active' : ''}
                            onClick={() => setPacePreset(opt.id)}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <label className="param-cell">
                      <div className="param-cell-head">
                        <span>精准倍速 (保音高)</span>
                        <span className="param-val">
                          {speed.toFixed(2)}×{' '}
                          {Math.abs(speed - 1.0) >= 0.01 ? (
                            <button
                              type="button"
                              className="param-reset-link"
                              onClick={(e) => {
                                e.preventDefault();
                                setSpeed(1.0);
                              }}
                            >
                              复位
                            </button>
                          ) : null}
                        </span>
                      </div>
                      <div className="slider-slot">
                        <input
                          className="glass-range"
                          type="range"
                          min={0.75}
                          max={1.5}
                          step={0.05}
                          value={speed}
                          onChange={(e) => setSpeed(Number(e.target.value))}
                        />
                      </div>
                    </label>

                    <label className="param-cell">
                      <div className="param-cell-head">
                        <span>换行段间停顿</span>
                        <span className="param-val">
                          {paragraphPauseMs === 0 ? '关闭' : `${paragraphPauseMs}ms`}
                        </span>
                      </div>
                      <div className="slider-slot">
                        <input
                          className="glass-range"
                          type="range"
                          min={0}
                          max={1500}
                          step={50}
                          value={paragraphPauseMs}
                          onChange={(e) => setParagraphPauseMs(Number(e.target.value))}
                        />
                      </div>
                    </label>

                    <div className="param-cell">
                      <div className="param-cell-head">
                        <span>响度均衡</span>
                        <span className="param-val">-16 LUFS</span>
                      </div>
                      <button
                        type="button"
                        className={`toggle-pill-btn ${normalizeLoudness ? 'active' : ''}`}
                        aria-pressed={normalizeLoudness}
                        onClick={() => setNormalizeLoudness((v) => !v)}
                        title="开启广播级 EBU R128 响度稳定，避免多段拼接音量波动"
                      >
                        <span className={`dot ${normalizeLoudness ? 'online' : 'offline'}`} />
                        {normalizeLoudness ? '已开启' : '已关闭'}
                      </button>
                    </div>
                  </div>

                  <div className="param-grid">
                    <label className="param-cell">
                      <span>推理引擎</span>
                      <select
                        className="glass-select"
                        aria-label="推理引擎"
                        value={ttsEngine}
                        onChange={(e) => {
                          setTtsEngine(e.target.value as 'breeze-local' | 'edge-tts');
                        }}
                      >
                        <option value="breeze-local">Breeze TTS 2 本机 GPU</option>
                        <option value="edge-tts">Edge-TTS 微软官方（兜底）</option>
                      </select>
                    </label>

                    {ttsEngine === 'edge-tts' ? (
                      <label className="param-cell" style={{ gridColumn: 'span 3' }}>
                        <span>Edge-TTS 官方神经音色</span>
                        <select
                          className="glass-select"
                          value={edgeVoice}
                          onChange={(e) => setEdgeVoice(e.target.value)}
                        >
                          {EDGE_TTS_VOICES.map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : (
                      <>
                        <label className="param-cell">
                          <div className="param-cell-head">
                            <span>CFG 引导强度</span>
                            <span className="param-val">
                              {isCfgLocked ? '1.0 (锁定)' : cfgScale.toFixed(1)}
                            </span>
                          </div>
                          {isCfgLocked ? (
                            <div className="param-locked-note" title="官方无负向分支模板强制 CFG = 1.0">
                              模板锁定 CFG=1.0
                            </div>
                          ) : (
                            <div className="slider-slot">
                              <input
                                className="glass-range"
                                type="range"
                                min={1}
                                max={8}
                                step={0.5}
                                value={cfgScale}
                                onChange={(e) => setCfgScale(Number(e.target.value))}
                              />
                            </div>
                          )}
                        </label>

                        <label className="param-cell">
                          <div className="param-cell-head">
                            <span>主干采样温度</span>
                            <span className="param-val">
                              {doSample ? temperature.toFixed(2) : 'GREEDY'}
                            </span>
                          </div>
                          <div className="slider-slot">
                            <input
                              className="glass-range"
                              type="range"
                              min={0.1}
                              max={1.3}
                              step={0.05}
                              disabled={!doSample}
                              value={temperature}
                              onChange={(e) => setTemperature(Number(e.target.value))}
                            />
                          </div>
                        </label>

                        <div className="param-cell">
                          <span>随机种子 (Seed)</span>
                          <div className="seed-input-wrap">
                            <input
                              type="number"
                              className="glass-input"
                              aria-label="随机种子"
                              value={seed}
                              onChange={(e) => setSeed(Number(e.target.value) || 42)}
                            />
                            <button
                              type="button"
                              className="btn-glass btn-icon-only"
                              onClick={randomizeSeed}
                              title="随机生成新种子（换一种笑声/语调演绎）"
                              aria-label="随机种子"
                            >
                              <IconDice />
                            </button>
                          </div>
                        </div>
                      </>
                    )}
                  </div>

                  {ttsEngine === 'breeze-local' && (
                    <div className="advanced-panel">
                      <div className="advanced-header">
                        <button
                          type="button"
                          className="advanced-toggle-btn"
                          aria-expanded={showAdvancedParams}
                          onClick={() => setShowAdvancedParams((v) => !v)}
                        >
                          <IconChevronRight
                            className={`advanced-chevron ${showAdvancedParams ? 'open' : ''}`}
                          />
                          高级声学与解码参数
                        </button>

                        <div className="advanced-summary">
                          <span className="param-chip">Depth {depthTemperature.toFixed(2)}</span>
                          <span className="param-chip">Rep {repetitionPenalty.toFixed(2)}</span>
                          <span className="param-chip">TopK {topK}</span>
                          <span className="param-chip">TopP {topP.toFixed(2)}</span>
                          <span className="param-chip">
                            {maxNewTokens}tok (~{Math.round(maxNewTokens / 12.5)}s)
                          </span>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => setShowOfficialGuide((v) => !v)}
                          >
                            {showOfficialGuide ? '收起官方指南' : '官方调优指南'}
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={resetOfficialDefaults}
                            title="恢复 Breeze TTS 2 官方默认参数 (CFG 4.0 · Temp 0.90 · Depth 0.90 · TopK 50 · TopP 1.00 · Rep 1.10)"
                          >
                            <IconReset />
                            官方默认
                          </button>
                        </div>
                      </div>

                      {showAdvancedParams ? (
                        <div className="advanced-body">
                          <div className="advanced-grid">
                            <label className="param-cell">
                              <div className="param-cell-head">
                                <span>深度解码温度 (Depth Temp)</span>
                                <span className="param-val">
                                  {doSample ? depthTemperature.toFixed(2) : 'GREEDY'}
                                </span>
                              </div>
                              <div className="slider-slot">
                                <input
                                  className="glass-range"
                                  type="range"
                                  min={0.1}
                                  max={1.3}
                                  step={0.05}
                                  disabled={!doSample}
                                  value={depthTemperature}
                                  onChange={(e) => setDepthTemperature(Number(e.target.value))}
                                />
                              </div>
                              <span className="param-hint">控制音色细节、气声与笑声自然度（官方 0.90）</span>
                            </label>

                            <label className="param-cell">
                              <div className="param-cell-head">
                                <span>重复惩罚 (Repetition Penalty)</span>
                                <span className="param-val">{repetitionPenalty.toFixed(2)}</span>
                              </div>
                              <div className="slider-slot">
                                <input
                                  className="glass-range"
                                  type="range"
                                  min={1.0}
                                  max={1.4}
                                  step={0.02}
                                  value={repetitionPenalty}
                                  onChange={(e) => setRepetitionPenalty(Number(e.target.value))}
                                />
                              </div>
                              <span className="param-hint">抑制拖尾、复读与循环笑声（官方 1.10）</span>
                            </label>

                            <label className="param-cell">
                              <div className="param-cell-head">
                                <span>Top-K 候选截断</span>
                                <span className="param-val">{topK === 0 ? 'OFF' : topK}</span>
                              </div>
                              <div className="slider-slot">
                                <input
                                  className="glass-range"
                                  type="range"
                                  min={0}
                                  max={100}
                                  step={5}
                                  disabled={!doSample}
                                  value={topK}
                                  onChange={(e) => setTopK(Number(e.target.value))}
                                />
                              </div>
                              <span className="param-hint">每步保留前 K 个声学 token（官方 50）</span>
                            </label>

                            <label className="param-cell">
                              <div className="param-cell-head">
                                <span>Top-P 核采样</span>
                                <span className="param-val">{topP.toFixed(2)}</span>
                              </div>
                              <div className="slider-slot">
                                <input
                                  className="glass-range"
                                  type="range"
                                  min={0.5}
                                  max={1.0}
                                  step={0.02}
                                  disabled={!doSample}
                                  value={topP}
                                  onChange={(e) => setTopP(Number(e.target.value))}
                                />
                              </div>
                              <span className="param-hint">累积概率截断，降低可使声线更稳（官方 1.00）</span>
                            </label>

                            <label className="param-cell">
                              <div className="param-cell-head">
                                <span>最大生成 Token (12.5Hz)</span>
                                <span className="param-val">
                                  {maxNewTokens} (~{Math.round(maxNewTokens / 12.5)}s)
                                </span>
                              </div>
                              <div className="slider-slot">
                                <input
                                  className="glass-range"
                                  type="range"
                                  min={250}
                                  max={1500}
                                  step={50}
                                  value={maxNewTokens}
                                  onChange={(e) => setMaxNewTokens(Number(e.target.value))}
                                />
                              </div>
                              <span className="param-hint">官方上限 1500 tokens，约合 120 秒单段音频</span>
                            </label>

                            <div className="param-cell">
                              <div className="param-cell-head">
                                <span>采样策略 (Do Sample)</span>
                                <span className="param-val">{doSample ? 'SAMPLE' : 'GREEDY'}</span>
                              </div>
                              <div className="segment-switch" role="group" aria-label="采样策略">
                                <button
                                  type="button"
                                  className={doSample ? 'active' : ''}
                                  onClick={() => setDoSample(true)}
                                >
                                  随机采样
                                </button>
                                <button
                                  type="button"
                                  className={!doSample ? 'active' : ''}
                                  onClick={() => setDoSample(false)}
                                >
                                  贪婪确定
                                </button>
                              </div>
                              <span className="param-hint">开启更富表现力，关闭可完全固定输出</span>
                            </div>
                          </div>
                        </div>
                      ) : null}

                      {showOfficialGuide ? (
                        <div className="guide-drawer" data-testid="official-tuning-guide">
                          <div className="field-label">
                            BreezeBlue / Breeze-TTS-2 官方配置速查（来源：官方 README 与 runtime.py）
                          </div>
                          <div className="guide-grid">
                            <div className="guide-item">
                              <strong>笑声与副语言规范</strong>
                              中文用方括号 <code>[笑]</code> <code>[叹气]</code> <code>[清嗓]</code> <code>[咳嗽]</code>；英文用圆括号 <code>(laugh)</code> <code>(sigh)</code>。放句首或停顿处并加空格，CFG 保持 3.5–4.0、Temp 0.90 最自然；若某次笑声不够自然，点种子骰子换 Seed 即可。
                            </div>
                            <div className="guide-item">
                              <strong>三大模式 CFG 规则</strong>
                              音色设计 (Design) 与音色导演 (Direction) 官方推荐 <code>CFG = 4.0</code> 强化指令跟随；纯声音克隆 (Clone) 无负向分支，官方强制 <code>CFG = 1.0</code>。指令语种须与正文一致。
                            </div>
                            <div className="guide-item">
                              <strong>官方标准解码默认值</strong>
                              <code>temperature = 0.9</code>、<code>depth_temperature = 0.9</code>、<code>top_k = 50</code>、<code>top_p = 1.0</code>、<code>repetition_penalty = 1.1</code>、帧率 <code>12.5 Hz</code>。若出现复读或拖长笑声，可将重复惩罚微调至 <code>1.15–1.20</code>。
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  )}
                </>
              )}

              <div className="action-bar">
                <div className="action-bar-info">
                  {narrationDisabledReason ? (
                    <span className="hint-warn">{narrationDisabledReason}</span>
                  ) : (
                    <span>
                      {voiceMode === 'recording'
                        ? '就绪 · 按真人音频时长对齐字幕'
                        : ttsEngine === 'edge-tts'
                          ? '就绪 · Edge-TTS 在线神经合成'
                          : breezeStatus?.modelLoaded
                            ? '就绪 · Breeze 权重已在显存热待命'
                            : '就绪 · 首次合成将自动加载模型到 RTX 显卡'}
                    </span>
                  )}
                </div>

                <div className="action-bar-buttons">
                  {voiceMode !== 'recording' &&
                  ttsEngine === 'breeze-local' &&
                  breezeStatus?.installed &&
                  !breezeStatus.modelLoaded ? (
                    <button
                      type="button"
                      className="btn-glass"
                      disabled={Boolean(busy)}
                      onClick={() => handleBreezeAction('start')}
                    >
                      预热显存
                    </button>
                  ) : null}

                  <button
                    type="button"
                    className="btn-glow"
                    disabled={Boolean(busy) || Boolean(narrationDisabledReason)}
                    onClick={handleCreateNarration}
                  >
                    {isSynthesizing ? <IconSpinner /> : <IconWave />}
                    {isSynthesizing
                      ? '正在合成语音...'
                      : voiceMode === 'recording'
                        ? '对齐真人录音'
                        : ttsEngine === 'edge-tts'
                          ? '生成 Edge-TTS 主旁白'
                          : '生成 Breeze 主旁白'}
                  </button>
                </div>
              </div>
                </>
              )}

              <HackerProgressBar
                state={synthState}
                metrics={metrics}
                onDismiss={() => setSynthState(INITIAL_SYNTH_STATE)}
              />

              {narrationInfo ? (
                <div className="audio-preview-box">
                  <audio controls src={narrationInfo.audioUrl} />
                </div>
              ) : null}
            </section>

            {/* Step 3: Draft, Avatar Clips & Caption Editing */}
            <section id="step-avatar" className="glass-card">
              <div className="card-head">
                <h2>
                  <span className="step-num">3</span>
                  选择形象与语音、生成数字人视频与字幕微调
                </h2>
                {draft ? <span className="glass-pill">Revision #{draft.revision}</span> : null}
              </div>

              {/* Source Binding Bar: Synced Avatar Profile + Step 2 Voice */}
              <div className="step3-binding-grid">
                <div className="step3-binding-box">
                  <div className="step3-binding-thumb">
                    {activeAvatarProfile?.primaryImageUrl || activePortraitAsset?.previewUrl ? (
                      <img
                        src={
                          activeAvatarProfile?.primaryImageUrl ||
                          activePortraitAsset?.previewUrl ||
                          ''
                        }
                        alt={activeAvatarProfile?.name || activePortraitAsset?.name || '数字人形象'}
                      />
                    ) : (
                      <span className="muted">无图</span>
                    )}
                  </div>
                  <div className="step3-binding-fields">
                    <div className="step3-binding-label">
                      <span>数字人形象</span>
                      {activeAvatarProfile ? (
                        <span
                          className={`step3-sync-tag ${
                            activeAvatarProfile.status === 'heygen_synced' ? 'ok' : 'info'
                          }`}
                        >
                          {activeAvatarProfile.status === 'heygen_synced'
                            ? 'HeyGen 已同步'
                            : '本地已存档'}
                        </span>
                      ) : activePortraitAsset ? (
                        <span className="step3-sync-tag info">素材库人像</span>
                      ) : (
                        <span className="step3-sync-tag warn">未配置形象</span>
                      )}
                    </div>
                    {avatarProfiles.length > 0 ? (
                      <select
                        className="glass-select select-sm"
                        aria-label="选择已同步的数字人形象"
                        value={activeAvatarProfile?.id || ''}
                        onChange={(e) => {
                          const next = avatarProfiles.find((p) => p.id === e.target.value);
                          if (next) handleAvatarProfileActivated(next);
                        }}
                      >
                        {avatarProfiles.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                            {p.status === 'heygen_synced' ? '（HeyGen 已同步）' : '（本地存档）'}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {activePortraitAsset
                          ? `默认使用素材：${activePortraitAsset.name}`
                          : '请先在上方「数字人形象档案室」上传并同步形象'}
                      </div>
                    )}
                  </div>
                </div>

                <div className="step3-binding-box">
                  <div className="step3-binding-fields">
                    <div className="step3-binding-label">
                      <span>口播语音（来自步骤 2）</span>
                      {activeVoiceAsset?.durationMs ? (
                        <span className="step3-sync-tag info">
                          {(activeVoiceAsset.durationMs / 1000).toFixed(2)}s
                        </span>
                      ) : (
                        <span className="step3-sync-tag warn">未选语音</span>
                      )}
                    </div>
                    <select
                      className="glass-select select-sm"
                      aria-label="选择步骤 2 语音"
                      value={selectedVoiceAssetId}
                      onChange={(e) => setSelectedVoiceAssetId(e.target.value)}
                    >
                      {audioAssets.length === 0 ? (
                        <option value="">请先在步骤 2 合成或上传语音</option>
                      ) : (
                        audioAssets.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                            {a.durationMs ? ` · ${(a.durationMs / 1000).toFixed(1)}s` : ''} (
                            {a.kind === 'narration' ? '合成旁白' : '上传录音'})
                          </option>
                        ))
                      )}
                    </select>
                    {activeVoiceAsset?.previewUrl ? (
                      <audio
                        key={activeVoiceAsset.id}
                        controls
                        src={activeVoiceAsset.previewUrl}
                        className="step3-mini-audio"
                      />
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="heygen-channel-bar">
                <label className="heygen-channel-field">
                  <span className="muted">镜头模式</span>
                  <select
                    className="glass-select select-sm"
                    aria-label="数字人镜头模式"
                    value={layoutMode}
                    onChange={(e) =>
                      setLayoutMode(e.target.value as 'full-avatar' | 'with-broll')
                    }
                  >
                    <option value="full-avatar">全程数字人连贯口播（1 条完整视频）</option>
                    <option value="with-broll">头尾口播 + 中间插播录屏</option>
                  </select>
                </label>

                <label className="heygen-channel-field">
                  <span className="muted">数字人通道</span>
                  <select
                    className="glass-select select-sm"
                    data-testid="step3-avatar-channel-select"
                    name="avatarChannel"
                    aria-label="数字人生成通道"
                    value={avatarChannel}
                    onChange={(e) => setAvatarChannel(e.target.value as AvatarChannel)}
                  >
                    <option value="auto">自动（优先 HeyGen，可按下方开关决定是否降级到本机）</option>
                    <option value="heygen-direct">HeyGen Direct v3（直连，失败直接报错）</option>
                    <option value="fal-heygen">Fal HeyGen（云端网关）</option>
                    <option value="local-ffmpeg">本机 FFmpeg（离线兜底）</option>
                  </select>
                </label>
                {avatarChannel === 'auto' ? (
                  <label className="heygen-channel-field">
                    <span className="muted">自动降级</span>
                    <input
                      type="checkbox"
                      data-testid="allow-local-fallback"
                      checked={allowLocalFallback}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setAllowLocalFallback(next);
                        try {
                          window.localStorage.setItem('dhw:allowLocalFallback', next ? '1' : '0');
                        } catch {
                          // ignore storage failures
                        }
                      }}
                    />
                    <span className="muted">HeyGen 失败时改用本机静帧，并明确提示原因</span>
                  </label>
                ) : null}

                {avatarChannel === 'auto' || avatarChannel === 'heygen-direct' ? (
                  <>
                    <label className="heygen-channel-field">
                      <span className="muted">模型</span>
                      <select
                        className="glass-select select-sm"
                        aria-label="HeyGen 数字人模型"
                        value={effectiveHeyGenModel}
                        onChange={(e) =>
                          setHeygenModel(e.target.value as HeyGenAvatarModel)
                        }
                      >
                        <option value="heygen-avatar-6-turbo">Avatar 6 Turbo</option>
                        <option value="heygen-avatar-6">Avatar 6 Standard</option>
                      </select>
                    </label>

                    <label className="heygen-channel-field">
                      <span className="muted">分辨率</span>
                      <select
                        className="glass-select select-sm"
                        aria-label="HeyGen 输出分辨率"
                        value={effectiveHeyGenResolution}
                        onChange={(e) =>
                          setHeygenResolution(e.target.value as HeyGenResolution)
                        }
                      >
                        <option value="1080p">1080p</option>
                        <option value="2k">2K</option>
                      </select>
                    </label>
                  </>
                ) : null}
              </div>

              <div className="pipeline-bar">
                <div className="pipeline-primary-steps">
                  <button
                    type="button"
                    className={
                      !draft || !step3Metrics.draftMatchesVoice ? 'btn-glow' : 'btn-glass'
                    }
                    disabled={Boolean(busy) || !activeVoiceAsset}
                    onClick={handleGenerateDraft}
                  >
                    {draft && step3Metrics.draftMatchesVoice ? (
                      <IconCheck />
                    ) : (
                      <span className="step-badge">1</span>
                    )}
                    {draft && !step3Metrics.draftMatchesVoice
                      ? '按新语音更新草稿'
                      : '生成/刷新剪辑草稿'}
                  </button>

                  <span className="pipeline-arrow" aria-hidden="true">
                    <IconChevronRight />
                  </span>

                  <button
                    type="button"
                    className="btn-glow"
                    data-testid="step3-generate-avatar-btn"
                    disabled={
                      Boolean(busy) ||
                      !activeVoiceAsset ||
                      !activePortraitAsset ||
                      preflightBlocksGeneration
                    }
                    title={
                      busy
                        ? busy
                        : !activeVoiceAsset
                          ? '请先完成步骤 2 的口播语音'
                          : !activePortraitAsset
                            ? '请先上传人像，或选择一个数字人形象'
                            : preflightBlocksGeneration
                              ? heygenPreflight?.blockers[0] || 'HeyGen 预检未通过'
                              : '使用当前形象和口播生成数字人视频'
                    }
                    onClick={handleGenerateAvatarClips}
                  >
                    {avatarLog && avatarGenProgress?.status === 'completed' ? (
                      <IconCheck />
                    ) : (
                      <span className="step-badge">2</span>
                    )}
                    {avatarGenProgress?.status === 'running'
                      ? `生成中 ${avatarGenProgress.progress}%...`
                      : '一键生成数字人口播'}
                  </button>
                  {!activeVoiceAsset || !activePortraitAsset ? (
                    <p className="muted" data-testid="generate-disabled-reason">
                      {!activeVoiceAsset
                        ? '生成按钮已禁用：还没有可用的口播语音。'
                        : '生成按钮已禁用：还没有可用的数字人形象。上传图片后会自动建档，也可以选择其他项目里的形象直接复用。'}
                    </p>
                  ) : activeAvatarProfile && activeAvatarProfile.projectId !== projectId ? (
                    <p className="muted" data-testid="cross-project-avatar-hint">
                      当前形象来自其他项目，生成时会自动复制到本项目，不用重新上传。
                    </p>
                  ) : null}
                </div>

                <button
                  type="button"
                  className={timelineDirty ? 'btn-glow' : 'btn-glass'}
                  disabled={Boolean(busy) || !draft || !timeline}
                  onClick={() => void handleSaveDraftEdits()}
                >
                  {timelineDirty ? <span className="dirty-dot" aria-hidden="true" /> : null}
                  保存字幕与配乐微调
                </button>
                {draftConflict ? (
                  <div className="diag-strip" data-testid="draft-conflict-actions">
                    <span>{draftConflict}</span>
                    <button type="button" className="btn-glass btn-xs" onClick={() => void reloadLatestDraft()}>
                      重新加载
                    </button>
                    <button
                      type="button"
                      className="btn-glow btn-xs"
                      onClick={() => void handleSaveDraftEdits(true)}
                    >
                      覆盖保存
                    </button>
                  </div>
                ) : null}
              </div>

              {/* Duration Breakdown & Accurate Cost Forecast */}
              <div
                className={`diag-strip heygen-preflight-strip step3-forecast-panel${
                  heygenPreflight?.ready || avatarChannel === 'local-ffmpeg'
                    ? ' diag-info'
                    : ''
                }`}
                data-testid="step3-heygen-preflight"
                data-role="heygen-preflight"
                role="status"
              >
                <div className="heygen-preflight-body">
                  <div className="step3-metrics-row">
                    <div className="step3-metric-cell">
                      <span className="muted">视频总时长</span>
                      <strong>
                        {step3Metrics.totalVideoSec > 0
                          ? `${step3Metrics.totalVideoSec.toFixed(2)}s`
                          : '—'}
                      </strong>
                      <span className="muted">
                        {timeline && step3Metrics.draftMatchesVoice
                          ? `共 ${timeline.clips.length} 段镜头`
                          : '按步骤 2 语音时长'}
                      </span>
                    </div>

                    <div className="step3-metric-cell">
                      <span className="muted">数字人出镜时长</span>
                      <strong>
                        {step3Metrics.avatarTotalSec > 0
                          ? `${step3Metrics.avatarTotalSec.toFixed(2)}s`
                          : '—'}
                      </strong>
                      <span className="muted">
                        {step3Metrics.avatarClips.length > 0
                          ? `${step3Metrics.avatarClips.length} 段口播 · 录屏 ${step3Metrics.brollTotalSec.toFixed(1)}s`
                          : '未拆分 B-roll（全段口播）'}
                      </span>
                    </div>

                    <div className="step3-metric-cell">
                      <span className="muted">HeyGen 计费秒数</span>
                      <strong>{step3Metrics.billedSeconds}s</strong>
                      <span className="muted">
                        {step3Metrics.avatarClips.length > 0
                          ? step3Metrics.avatarClips
                              .map((c) => `#${c.seq}:${c.durationSec.toFixed(1)}s→${c.billedSec}s`)
                              .join(' + ')
                          : `单段向上取整 (${step3Metrics.creditsPerSec} 积分/秒)`}
                      </span>
                    </div>

                    <div className="step3-metric-cell">
                      <span className="muted">预计费用 & 余额</span>
                      <strong>
                        {avatarChannel === 'local-ffmpeg'
                          ? '本机免费 ($0.00)'
                          : `${step3Metrics.estimatedCredits} 积分 ($${step3Metrics.estimatedUsd.toFixed(2)})`}
                      </strong>
                      <span className="muted">
                        {step3Metrics.walletUsd !== null
                          ? `余额 $${step3Metrics.walletUsd.toFixed(2)} → 余 $${Math.max(0, step3Metrics.remainingUsd ?? 0).toFixed(2)}`
                          : heygenPreflight
                            ? `状态：${heygenPreflight.status}`
                            : '未查询余额'}
                      </span>
                    </div>
                  </div>

                  <div className="heygen-preflight-summary" style={{ marginTop: 8 }}>
                    <strong>
                      {heygenPreflightLoading
                        ? 'HeyGen 预检查询中...'
                        : heygenPreflightError
                          ? 'HeyGen 预检查询失败'
                          : heygenPreflight?.ready
                            ? 'HeyGen 预检就绪'
                            : 'HeyGen 预检受阻'}
                    </strong>
                    {heygenPreflight ? (
                      <span>
                        {effectiveHeyGenModel} ({effectiveHeyGenResolution}) · 状态:{' '}
                        {heygenPreflight.status}
                        {formatHeyGenBalanceShort(heygenPreflight.statusSummary)
                          ? ` · 剩余 ${formatHeyGenBalanceShort(heygenPreflight.statusSummary)}`
                          : ''}
                      </span>
                    ) : null}
                  </div>
                  {heygenPreflightError ? (
                    <div className="heygen-preflight-note">{heygenPreflightError}</div>
                  ) : null}
                  {heygenPreflight?.blockers.length ? (
                    <div className="heygen-preflight-note">
                      阻塞项：{heygenPreflight.blockers.join('；')}
                    </div>
                  ) : null}
                  {heygenPreflight?.warnings.length ? (
                    <div className="heygen-preflight-note">
                      提示：{heygenPreflight.warnings.join('；')}
                    </div>
                  ) : null}
                </div>
                <div className="diag-actions">
                  <button
                    type="button"
                    className="btn-glass btn-sm"
                    data-testid="step3-preflight-refresh-btn"
                    onClick={() => void refreshHeyGenPreflight()}
                  >
                    {heygenPreflightLoading ? '刷新中...' : '刷新预检'}
                  </button>
                  <button
                    type="button"
                    className="btn-glass btn-sm"
                    onClick={() => setHeygenOpen(true)}
                  >
                    配置 HeyGen
                  </button>
                </div>
              </div>

              {/* Live Avatar Generation Progress Bar */}
              {avatarGenProgress ? (
                <div
                  className={`avatar-progress-panel status-${avatarGenProgress.status}`}
                  data-testid="avatar-progress-panel"
                  role="status"
                  aria-live="polite"
                >
                  <div className="avatar-progress-head">
                    <div className="avatar-progress-title">
                      <span
                        className={`dot ${
                          avatarGenProgress.status === 'running'
                            ? 'live-pulse online'
                            : avatarGenProgress.status === 'completed'
                              ? 'online'
                              : 'offline'
                        }`}
                      />
                      <strong>
                        {avatarGenProgress.status === 'running'
                          ? `正在生成数字人口播（第 ${Math.max(1, avatarGenProgress.currentClipIndex)}/${Math.max(1, avatarGenProgress.totalClips)} 段 · ${avatarGenProgress.stage}）`
                          : avatarGenProgress.status === 'degraded'
                            ? '已改用本机静帧，不是云端成片'
                            : avatarGenProgress.status === 'completed'
                              ? '数字人口播已生成'
                              : '数字人口播生成失败'}
                      </strong>
                    </div>
                    <div className="avatar-progress-stats">
                      <span>{avatarGenProgress.progress}%</span>
                      <span>·</span>
                      <span>耗时 {avatarElapsedSec.toFixed(1)}s</span>
                      {avatarGenProgress.channel ? (
                        <>
                          <span>·</span>
                          <span>通道 {avatarGenProgress.channel}</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <div className="avatar-progress-track">
                    <div
                      className="avatar-progress-fill"
                      style={{ width: `${avatarGenProgress.progress}%` }}
                    />
                  </div>
                  <div className="avatar-progress-detail">{avatarGenProgress.detail}</div>
                  {avatarGenProgress.status === 'completed' ||
                  avatarGenProgress.status === 'degraded' ? (
                    <div className="avatar-progress-actions">
                      <button
                        type="button"
                        className="btn-glow btn-xs"
                        onClick={scrollToVideoPreview}
                      >
                        在步骤 4 预览下载
                      </button>
                      <button
                        type="button"
                        className="btn-glass btn-xs"
                        onClick={() => openOutputsCenter('avatars')}
                      >
                        打开全部成品库
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => void openLocalFolder('avatars', projectId)}
                      >
                        打开本地目录 ↗
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {avatarLog ? (
                <p className="muted" style={{ marginTop: 12, marginBottom: 0 }}>
                  {avatarLog}
                </p>
              ) : null}

              {timeline ? (
                <div>
                  <div className="caption-editor-head">
                    <span className="muted">
                      镜头 {timeline.clips.length} 段 · 总时长{' '}
                      {(timeline.durationInFrames / timeline.canvas.fps).toFixed(1)}s
                    </span>
                    {timeline.music ? (
                      <label className="music-slider-label">
                        配乐音量 {Math.round(timeline.music.volume * 100)}%
                        <input
                          className="glass-range"
                          type="range"
                          min={0}
                          max={0.5}
                          step={0.02}
                          value={timeline.music.volume}
                          onChange={(e) => {
                            setTimelineDirty(true);
                            setTimeline({
                              ...timeline,
                              music: {
                                ...timeline.music!,
                                volume: Number(e.target.value),
                              },
                            });
                          }}
                        />
                      </label>
                    ) : null}
                    <button
                      type="button"
                      className="btn-glass btn-xs"
                      data-testid="add-caption"
                      onClick={() => {
                        const fps = timeline.canvas.fps || 30;
                        const duration = timeline.durationInFrames;
                        const preferred = timeline.captions.at(-1)?.endFrame ?? 0;
                        const start = Math.max(0, Math.min(preferred, Math.max(0, duration - 2)));
                        const endFrame = Math.max(start + 1, Math.min(duration, start + fps * 2));
                        if (endFrame > duration || endFrame <= start) {
                          setError('当前成片时长不够，无法再添加字幕。');
                          return;
                        }
                        setTimelineDirty(true);
                        setTimeline({
                          ...timeline,
                          captions: [
                            ...timeline.captions,
                            { text: '新字幕', startFrame: start, endFrame },
                          ],
                        });
                      }}
                    >
                      添加字幕
                    </button>
                  </div>
                  {timeline.captions.length === 0 ? (
                    <p className="muted">当前没有字幕，点击「添加字幕」插入一句。</p>
                  ) : null}
                  {timeline.captions.map((cap, idx) => (
                    <div key={idx} className="caption-row">
                      <span className="muted">
                        [{cap.startFrame}-{cap.endFrame}]
                      </span>
                      <span className="muted">
                        {((cap.endFrame - cap.startFrame) / (timeline.canvas.fps || 30)).toFixed(1)}s
                      </span>
                      <input
                        className="glass-input"
                        aria-label={`字幕第 ${idx + 1} 句`}
                        value={cap.text}
                        onChange={(e) => {
                          const next = [...timeline.captions];
                          next[idx] = { ...cap, text: e.target.value };
                          setTimelineDirty(true);
                          setTimeline({ ...timeline, captions: next });
                        }}
                      />
                    </div>
                  ))}
                </div>
              ) : null}
            </section>

            {/* Step 4: Generated Video Preview & Delivery Studio */}
            <div id="step-delivery">
            <VideoPreviewStudio
              projectId={projectId}
              clips={generatedVideoClips}
              renderedOutputs={outputs?.renders ?? []}
              selectedClipId={activePreviewClip?.id ?? null}
              onSelectClip={setSelectedPreviewClipId}
              avatarGenProgress={avatarGenProgress}
              avatarElapsedSec={avatarElapsedSec}
              canGenerate={Boolean(activeVoiceAsset && activePortraitAsset)}
              busy={busy}
              onGenerate={() => void handleGenerateAvatarClips()}
              draft={draft}
              timelineDirty={timelineDirty}
              renderJob={renderJob}
              renderDownloadUrl={renderDownloadUrl}
              renderError={renderError}
              workerOnline={workerOnline}
              onSubmitRender={() => void handleSubmitFinalRender()}
              onRefresh={() => refreshOutputs(projectId)}
              onOpenOutputsCenter={() => openOutputsCenter('renders')}
            />
            </div>
          </div>

          <aside className="preview-sticky">
            {/* Real-time Telemetry Panel (Compact collapsible strip by default so preview fits viewport) */}
            <div className={`glass-card perf-card${perfExpanded ? ' is-expanded' : ' is-compact'}`}>
              <button
                type="button"
                className="perf-compact-toggle"
                aria-expanded={perfExpanded}
                onClick={() => setPerfExpanded((v) => !v)}
              >
                <span className="perf-compact-title">
                  <span className={`dot ${metrics ? 'live-pulse' : 'offline'}`} />
                  <strong>硬件监控</strong>
                </span>
                <span className="perf-compact-summary">
                  {metrics?.gpuAvailable ? (
                    <>
                      <span>GPU {metrics.gpuUtilPercent ?? 0}%</span>
                      <span>VRAM {fmtGb(metrics.vramUsedMb)}/{fmtGb(metrics.vramTotalMb)}</span>
                      {metrics.gpuTempC != null ? <span>{metrics.gpuTempC}°C</span> : null}
                    </>
                  ) : (
                    <span>
                      CPU {metrics?.cpuPercent ?? 0}% · RAM {metrics?.ramPercent ?? 0}%
                    </span>
                  )}
                </span>
                <IconChevronRight className={`advanced-chevron ${perfExpanded ? 'open' : ''}`} />
              </button>

              {perfExpanded ? (
              <div className="perf-list">
                {metrics?.gpuAvailable ? (
                  <>
                    <div className="perf-gpu-name" title={metrics.gpuName ?? undefined}>
                      {metrics.gpuName}
                    </div>
                    <div className="perf-item">
                      <div className="perf-meta">
                        <span className="perf-label">GPU 算力占用</span>
                        <span className="perf-value">{metrics.gpuUtilPercent ?? 0}%</span>
                      </div>
                      <div className="perf-bar">
                        <div
                          className={`perf-bar-fill ${barTone(metrics.gpuUtilPercent)}`}
                          style={{ width: `${metrics.gpuUtilPercent ?? 0}%` }}
                        />
                      </div>
                    </div>
                    <div className="perf-item">
                      <div className="perf-meta">
                        <span className="perf-label">显存占用 (VRAM)</span>
                        <span className="perf-value">
                          {fmtGb(metrics.vramUsedMb)} / {fmtGb(metrics.vramTotalMb)} ({metrics.vramPercent ?? 0}%)
                        </span>
                      </div>
                      <div className="perf-bar">
                        <div
                          className={`perf-bar-fill ${barTone(metrics.vramPercent)}`}
                          style={{ width: `${metrics.vramPercent ?? 0}%` }}
                        />
                      </div>
                    </div>
                  </>
                ) : metrics?.gpuProbeDone ? (
                  <div className="muted">未检测到 NVIDIA GPU（仅监控 CPU / RAM）</div>
                ) : (
                  <div className="muted">正在连接 GPU 实时遥测流...</div>
                )}

                <div className="perf-item">
                  <div className="perf-meta">
                    <span className="perf-label">系统内存 (RAM)</span>
                    <span className="perf-value">
                      {fmtGb(metrics?.ramUsedMb)} / {fmtGb(metrics?.ramTotalMb)} ({metrics?.ramPercent ?? 0}%)
                    </span>
                  </div>
                  <div className="perf-bar">
                    <div
                      className={`perf-bar-fill ${barTone(metrics?.ramPercent)}`}
                      style={{ width: `${metrics?.ramPercent ?? 0}%` }}
                    />
                  </div>
                </div>

                <div className="perf-item">
                  <div className="perf-meta">
                    <span className="perf-label">CPU 占用 ({metrics?.cpuCores ?? '-'} 核)</span>
                    <span className="perf-value">{metrics?.cpuPercent ?? 0}%</span>
                  </div>
                  <div className="perf-bar">
                    <div
                      className={`perf-bar-fill ${barTone(metrics?.cpuPercent)}`}
                      style={{ width: `${metrics?.cpuPercent ?? 0}%` }}
                    />
                  </div>
                </div>
              </div>
              ) : null}
            </div>

            {/* Generated Video Sticky Preview */}
            <div className="glass-card">
              <div className="card-head">
                <h2>视频生成预览</h2>
                <span className="muted">
                  {activePreviewClip?.width && activePreviewClip?.height
                    ? `${activePreviewClip.width}×${activePreviewClip.height}`
                    : '9:16 竖屏'}
                </span>
              </div>
              <div className="player-bezel">
                {activePreviewClip && activePreviewClip.exists ? (
                  <video
                    key={`side-${activePreviewClip.id}`}
                    src={activePreviewClip.previewUrl}
                    controls
                    playsInline
                    preload="metadata"
                    className="sidebar-preview-video"
                  />
                ) : (
                  <div className="player-empty">
                    <span>在步骤 3 点击「一键生成数字人口播」后，最新成片将自动显示在此实时预览</span>
                  </div>
                )}
              </div>
              {activePreviewClip ? (
                <div className="sidebar-preview-foot">
                  <div className="sidebar-preview-meta">
                    <strong title={activePreviewClip.name}>{activePreviewClip.name}</strong>
                    <span className="muted">
                      {activePreviewClip.durationMs
                        ? `${(activePreviewClip.durationMs / 1000).toFixed(2)}s`
                        : '—'}
                    </span>
                  </div>
                  <div className="sidebar-preview-actions">
                    {activePreviewClip.exists ? (
                      <a
                        className="btn-glow btn-glow-success btn-xs"
                        href={buildStorageDownloadHref(
                          activePreviewClip.previewUrl,
                          `${activePreviewClip.name.replace(/\.mp4$/i, '')}.mp4`,
                        )}
                        download={`${activePreviewClip.name.replace(/\.mp4$/i, '')}.mp4`}
                      >
                        <IconDownload />
                        下载
                      </a>
                    ) : null}
                    <button
                      type="button"
                      className="btn-glass btn-xs"
                      onClick={scrollToVideoPreview}
                    >
                      <IconFilm />
                      展开详情
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </aside>
        </main>
      </div>

      <AgentMcpDrawer
        open={agentOpen}
        projectId={projectId}
        onClose={() => setAgentOpen(false)}
        onActiveChange={setAgentRunning}
        onSyncAssets={refreshAssets}
      />

      <HeyGenDrawer
        open={heygenOpen}
        status={heygenStatus}
        usageSpec={heygenPreflight?.usageSpec ?? null}
        onClose={handleCloseHeyGenDrawer}
        onStatusUpdated={handleHeyGenStatusUpdated}
      />

      <BreezeCloudDrawer
        open={breezeCloudOpen}
        status={breezeCloudStatus}
        localInstalled={Boolean(breezeStatus?.installed)}
        onClose={handleCloseBreezeCloudDrawer}
        onStatusUpdated={handleBreezeCloudStatusUpdated}
        onOpenLocalDeploy={() => setBreezeDeployOpen(true)}
      />

      <BreezeLocalDeployModal
        open={breezeDeployOpen}
        onClose={() => {
          setBreezeDeployOpen(false);
          void getBreezeDeployStatus().then(setBreezeDeployState).catch(() => {});
          void refreshBreeze();
        }}
        onUseCloud={() => handleSelectStudioWorkspaceMode('cloud')}
        onDeployCompleted={() => {
          void refreshBreeze();
          void getBreezeDeployStatus().then(setBreezeDeployState).catch(() => {});
        }}
        onSwitchToLocalAndWarmup={() => {
          handleSelectStudioWorkspaceMode('local');
          void refreshBreeze();
          void handleBreezeAction('start');
        }}
      />

      <EnvDoctorModal
        open={envDoctorOpen}
        initialReport={envDoctorReport}
        onClose={() => setEnvDoctorOpen(false)}
        onReportUpdated={setEnvDoctorReport}
      />

      <OutputsDrawer
        open={outputsOpen}
        projectId={projectId}
        outputs={outputs}
        initialTab={outputsInitialTab}
        onClose={() => setOutputsOpen(false)}
        onRefresh={() => refreshOutputs(projectId)}
      />
    </>
  );
};
