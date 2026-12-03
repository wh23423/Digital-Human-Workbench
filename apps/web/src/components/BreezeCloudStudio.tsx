import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AvatarProfileRecord,
  BreezeCloudDesignPreview,
  BreezeCloudModelId,
  BreezeCloudStatusResponse,
  BreezeCloudVoice,
} from '@dh/shared';
import {
  type AssetWithPreview,
  createBreezeCloudDesignPreview,
  deleteBreezeCloudVoice,
  formatApiError,
  listBreezeCloudVoices,
  saveBreezeCloudVoice,
} from '../api.js';
import { KaikouCloneWizard, type SelectedClonedVoiceMeta } from './KaikouCloneWizard.js';

export type CloudStudioMode = 'library' | 'design' | 'clone' | 'recording';

export interface CloudSynthSubmitParams {
  mode: CloudStudioMode;
  voiceId: string;
  voiceName: string;
  modelId: BreezeCloudModelId;
  languageCode?: string;
  instructions?: string;
  guidanceScale: number;
  speed: number;
  volume: number;
  useSpeakerBoost: boolean;
  withTimestamps: boolean;
  paragraphPauseMs: number;
  normalizeLoudness: boolean;
  audioAssetId?: string;
}

export interface BreezeCloudStudioProps {
  projectId: string;
  cloudStatus: BreezeCloudStatusResponse | null;
  audioAssets: AssetWithPreview[];
  avatarProfiles: AvatarProfileRecord[];
  activeAvatarProfile: AvatarProfileRecord | null;
  narrationText: string;
  onChangeNarrationText: (next: string) => void;
  selectedAudioId: string;
  onChangeSelectedAudioId: (id: string) => void;
  refAudioAssetId: string;
  onSelectRef: (assetId: string, refText: string, cloudVoiceId?: string | null) => void;
  onClearRef: () => void;
  onAssetsChanged: () => Promise<void> | void;
  onProfileUpdated: (profile: AvatarProfileRecord) => void;
  onActiveVoiceMetaChange: (meta: SelectedClonedVoiceMeta | null) => void;
  onOpenCloudDrawer: () => void;
  onRefreshCloudStatus: () => Promise<void> | void;
  busy: string | null;
  isSynthesizing: boolean;
  onSynthesize: (params: CloudSynthSubmitParams) => Promise<void>;
  onSelectedCloudVoiceChange?: (
    voice: { voiceId: string; name: string; previewUrl: string | null } | null,
  ) => void;
}

const CLOUD_VOCAL_EVENTS_ZH = [
  { label: '笑声', value: '[笑]', title: '中文标准笑声标签 [笑]' },
  { label: '轻笑', value: '[轻笑]', title: '中文轻笑标签 [轻笑]' },
  { label: '叹气', value: '[叹气]', title: '中文叹气标签 [叹气]' },
  { label: '咳嗽', value: '[咳嗽]', title: '中文咳嗽标签 [咳嗽]' },
  { label: '清嗓', value: '[清嗓]', title: '云端规范中文清嗓标签 [清嗓]' },
];

const CLOUD_VOCAL_EVENTS_EN = [
  { label: '(laughs)', value: '(laughs)', title: '云端规范英文笑声 (laughs)' },
  { label: '(sighs)', value: '(sighs)', title: '云端规范英文叹气 (sighs)' },
  { label: '(chuckles)', value: '(chuckles)', title: '云端规范英文轻笑 (chuckles)' },
];

const CLOUD_PAUSE_TAGS = [
  { label: '停顿0.5s', value: '[停顿0.5s]', title: '由本地精准插入 0.5 秒静音（不扣云端字符费）' },
  { label: '停顿1.0s', value: '[停顿1.0s]', title: '由本地精准插入 1.0 秒静音（不扣云端字符费）' },
];

const CLOUD_DESIGN_PRESETS = [
  {
    id: 'zh-female-warm',
    label: '温柔女主播',
    languageCode: 'zh',
    description: '一位温柔自信的年轻女性，普通话标准清晰，语气亲切自然，富有感染力，适合知识与产品讲解。',
    sampleText: '大家好，欢迎来到今天的分享！其实把复杂流程拆清楚后，每个人都能轻松上手。',
  },
  {
    id: 'zh-male-steady',
    label: '沉稳科技男声',
    languageCode: 'zh',
    description: '一位三十岁左右的沉稳男性，声线低沉有磁性，吐字干脆清晰，带专业科技博主气质。',
    sampleText: '今天我们直接看实测结果，不绕弯子，三分钟讲透这套方案的核心优势。',
  },
  {
    id: 'zh-story',
    label: '故事旁白男声',
    languageCode: 'zh',
    description: '一位声音温和厚实的讲故事男声，节奏从容舒缓，情绪细腻有画面感。',
    sampleText: '夜色慢慢落下来，窗外的灯光一点点亮起，我们的故事就从这里开始。',
  },
  {
    id: 'en-host',
    label: 'Warm EN Host',
    languageCode: 'en',
    description: 'A warm, articulate young woman with a natural American accent and friendly podcast energy.',
    sampleText: 'Welcome back everyone! Today we are breaking down a surprisingly simple workflow.',
  },
];

const CLOUD_DIRECTION_PRESETS = [
  { id: 'natural', label: '自然亲切', instruction: '语气轻松自然，像面对面和朋友聊天，停顿舒缓。' },
  { id: 'energetic', label: '干货活力', instruction: '语速明快有活力，重点清晰有力，带一点轻松笑意。' },
  { id: 'calm', label: '沉稳专业', instruction: '语气沉稳克制，吐字清楚，专业可信，节奏不急躁。' },
  { id: 'warm', label: '温暖治愈', instruction: '语气温柔舒缓，略带微笑与呼吸感，娓娓道来。' },
];

const ACCENT_OPTIONS = [
  { value: '', label: '全部口音' },
  { value: 'mandarin_beijing', label: '北京话' },
  { value: 'mandarin_northeastern', label: '东北话' },
  { value: 'mandarin_sichuan', label: '四川话' },
  { value: 'mandarin_shanghai', label: '上海口音' },
  { value: 'mandarin_taiwan', label: '台湾腔' },
  { value: 'cantonese', label: '粤语' },
  { value: 'american', label: '美式英语' },
  { value: 'british', label: '英式英语' },
];

function estimateCreditsClient(rawText: string): {
  chars: number;
  cjk: number;
  units: number;
  credits: number;
} {
  const effective = rawText
    .replace(
      /\[(?:停顿|pause)\s*[:：]?\s*\d+(?:\.\d+)?\s*(?:ms|s|秒)?\s*\]|\(pause\s*[:：]?\s*\d+(?:\.\d+)?\s*(?:ms|s|秒)?\s*\)/gi,
      '',
    )
    .trim();
  let chars = 0;
  let cjk = 0;
  for (const ch of effective) {
    chars += 1;
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af)
    ) {
      cjk += 1;
    }
  }
  const units = cjk * 2 + (chars - cjk);
  return {
    chars,
    cjk,
    units,
    credits: Math.round((units / 10) * 100) / 100,
  };
}

export const BreezeCloudStudio: React.FC<BreezeCloudStudioProps> = ({
  projectId,
  cloudStatus,
  audioAssets,
  avatarProfiles,
  activeAvatarProfile,
  narrationText,
  onChangeNarrationText,
  selectedAudioId,
  onChangeSelectedAudioId,
  refAudioAssetId,
  onSelectRef,
  onClearRef,
  onAssetsChanged,
  onProfileUpdated,
  onActiveVoiceMetaChange,
  onOpenCloudDrawer,
  onRefreshCloudStatus,
  busy,
  isSynthesizing,
  onSynthesize,
  onSelectedCloudVoiceChange,
}) => {
  const [cloudMode, setCloudMode] = useState<CloudStudioMode>('library');

  // Voice Library state
  const [voiceScope, setVoiceScope] = useState<'default' | 'personal' | 'all'>('default');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterLang, setFilterLang] = useState<'zh' | 'en' | ''>('zh');
  const [filterAccent, setFilterAccent] = useState('');
  const [filterGender, setFilterGender] = useState<'' | 'male' | 'female'>('');
  const [voices, setVoices] = useState<BreezeCloudVoice[]>([]);
  const [voicesTotal, setVoicesTotal] = useState(0);
  const [voicesLoading, setVoicesLoading] = useState(false);
  const [voicesError, setVoicesError] = useState<string | null>(null);
  const [deletingVoiceId, setDeletingVoiceId] = useState<string | null>(null);

  // Selected active cloud voice
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>(
    () => cloudStatus?.config.defaultVoiceId || '',
  );
  const [selectedVoiceName, setSelectedVoiceName] = useState<string>('');
  const [selectedVoicePreviewUrl, setSelectedVoicePreviewUrl] = useState<string | null>(null);
  const [manualVoiceIdInput, setManualVoiceIdInput] = useState('');

  // Audio preview playback
  const [playingId, setPlayingId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Cloud Voice Design (2-step: generate previews -> save as cloud voice_id)
  const [designDesc, setDesignDesc] = useState(CLOUD_DESIGN_PRESETS[0].description);
  const [designSampleText, setDesignSampleText] = useState(CLOUD_DESIGN_PRESETS[0].sampleText);
  const [designLang, setDesignLang] = useState('zh');
  const [designPreviewCount, setDesignPreviewCount] = useState(2);
  const [designGuidance, setDesignGuidance] = useState(4.0);
  const [designLoading, setDesignLoading] = useState(false);
  const [designError, setDesignError] = useState<string | null>(null);
  const [designPreviews, setDesignPreviews] = useState<BreezeCloudDesignPreview[]>([]);
  const [savingDesignId, setSavingDesignId] = useState<string | null>(null);
  const [designSaveName, setDesignSaveName] = useState('');

  // Cloud TTS real parameters (strictly schema-verified!)
  const [modelId, setModelId] = useState<BreezeCloudModelId>(
    () => cloudStatus?.config.defaultModel || 'breeze-tts-2',
  );
  const [languageCode, setLanguageCode] = useState<string>('zh');
  const [instructions, setInstructions] = useState('');
  const [guidanceScale, setGuidanceScale] = useState(4.0);
  const [speed, setSpeed] = useState(1.0);
  const [volume, setVolume] = useState(1.0);
  const [useSpeakerBoost, setUseSpeakerBoost] = useState(true);
  const [withTimestamps, setWithTimestamps] = useState(true);
  const [paragraphPauseMs, setParagraphPauseMs] = useState(250);
  const [normalizeLoudness, setNormalizeLoudness] = useState(true);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (cloudStatus?.config.defaultModel) {
      setModelId(cloudStatus.config.defaultModel);
    }
    if (cloudStatus?.config.defaultVoiceId && !selectedVoiceId) {
      setSelectedVoiceId(cloudStatus.config.defaultVoiceId);
      setSelectedVoiceName(cloudStatus.config.defaultVoiceId);
    }
  }, [cloudStatus?.config.defaultModel, cloudStatus?.config.defaultVoiceId, selectedVoiceId]);

  useEffect(() => {
    if (selectedVoiceId) {
      onSelectedCloudVoiceChange?.({
        voiceId: selectedVoiceId,
        name: selectedVoiceName || selectedVoiceId,
        previewUrl: selectedVoicePreviewUrl,
      });
    } else {
      onSelectedCloudVoiceChange?.(null);
    }
  }, [selectedVoiceId, selectedVoiceName, selectedVoicePreviewUrl, onSelectedCloudVoiceChange]);

  const stopPreview = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    setPlayingId(null);
  }, []);

  useEffect(() => () => stopPreview(), [stopPreview]);

  const togglePlayUrl = (id: string, url: string | null) => {
    if (!url) return;
    if (playingId === id) {
      stopPreview();
      return;
    }
    stopPreview();
    const audio = new Audio(url);
    audioRef.current = audio;
    setPlayingId(id);
    audio.onended = () => setPlayingId(null);
    audio.onerror = () => setPlayingId(null);
    void audio.play().catch(() => setPlayingId(null));
  };

  const fetchVoices = useCallback(
    async (refresh = false) => {
      if (!cloudStatus?.loggedIn) return;
      setVoicesLoading(true);
      setVoicesError(null);
      try {
        const res = await listBreezeCloudVoices({
          voiceType: voiceScope,
          search: searchQuery.trim() || undefined,
          languageCode: filterLang || undefined,
          accent: filterAccent || undefined,
          gender: filterGender || undefined,
          sort: voiceScope === 'default' && !searchQuery.trim() ? 'trend' : 'created_at_unix',
          pageSize: 30,
          refresh,
        });
        setVoices(res.voices);
        setVoicesTotal(res.total);
        // Auto-select first voice if none selected yet
        if (!selectedVoiceId && res.voices.length > 0) {
          const first = res.voices[0];
          setSelectedVoiceId(first.voiceId);
          setSelectedVoiceName(first.name);
          setSelectedVoicePreviewUrl(first.previewUrl);
        }
      } catch (err) {
        setVoicesError(formatApiError(err));
      } finally {
        setVoicesLoading(false);
      }
    },
    [
      cloudStatus?.loggedIn,
      voiceScope,
      searchQuery,
      filterLang,
      filterAccent,
      filterGender,
      selectedVoiceId,
    ],
  );

  useEffect(() => {
    if (!cloudStatus?.loggedIn || cloudMode !== 'library') return;
    const timer = window.setTimeout(() => {
      void fetchVoices(false);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [cloudStatus?.loggedIn, cloudMode, fetchVoices]);

  const handleSelectCloudVoice = (v: BreezeCloudVoice) => {
    setSelectedVoiceId(v.voiceId);
    setSelectedVoiceName(v.name);
    setSelectedVoicePreviewUrl(v.previewUrl);
  };

  const handleApplyManualVoiceId = () => {
    const trimmed = manualVoiceIdInput.trim();
    if (!trimmed) return;
    setSelectedVoiceId(trimmed);
    setSelectedVoiceName(`手动音色 (${trimmed})`);
    setSelectedVoicePreviewUrl(null);
    setManualVoiceIdInput('');
  };

  const [confirmDeleteVoiceId, setConfirmDeleteVoiceId] = useState<string | null>(null);

  const handleDeletePersonalCloudVoice = async (
    v: BreezeCloudVoice,
    e: React.MouseEvent,
  ) => {
    e.stopPropagation();
    if (deletingVoiceId) return;
    if (confirmDeleteVoiceId !== v.voiceId) {
      setConfirmDeleteVoiceId(v.voiceId);
      window.setTimeout(() => {
        setConfirmDeleteVoiceId((prev) => (prev === v.voiceId ? null : prev));
      }, 3200);
      return;
    }
    setConfirmDeleteVoiceId(null);
    setDeletingVoiceId(v.voiceId);
    setVoicesError(null);
    try {
      await deleteBreezeCloudVoice(v.voiceId);
      if (selectedVoiceId === v.voiceId) {
        setSelectedVoiceId('');
        setSelectedVoiceName('');
        setSelectedVoicePreviewUrl(null);
      }
      await fetchVoices(true);
    } catch (err) {
      setVoicesError(`删除云端音色失败：${formatApiError(err)}`);
    } finally {
      setDeletingVoiceId(null);
    }
  };

  const handleGenerateDesignPreviews = async () => {
    if (designLoading || !designDesc.trim()) return;
    setDesignLoading(true);
    setDesignError(null);
    setDesignPreviews([]);
    try {
      const res = await createBreezeCloudDesignPreview({
        voiceDescription: designDesc.trim(),
        text: designSampleText.trim() || undefined,
        modelId,
        languageCode: designLang || 'zh',
        guidanceScale: designGuidance,
        previewCount: designPreviewCount,
      });
      setDesignPreviews(res.previews);
      if (!designSaveName.trim()) {
        setDesignSaveName(`云端设计音色_${new Date().toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5)}`);
      }
      void onRefreshCloudStatus();
    } catch (err) {
      setDesignError(formatApiError(err));
    } finally {
      setDesignLoading(false);
    }
  };

  const handleSaveDesignPreview = async (preview: BreezeCloudDesignPreview, idx: number) => {
    if (savingDesignId) return;
    const finalName = designSaveName.trim() || `云端设计音色 #${idx + 1}`;
    setSavingDesignId(preview.generatedVoiceId);
    setDesignError(null);
    try {
      const res = await saveBreezeCloudVoice({
        generatedVoiceId: preview.generatedVoiceId,
        voiceName: finalName,
        voiceDescription: designDesc.trim(),
        languageCode: designLang || 'zh',
      });
      setSelectedVoiceId(res.voice.voiceId);
      setSelectedVoiceName(res.voice.name);
      setSelectedVoicePreviewUrl(res.voice.previewUrl || preview.audioDataUrl);
      setVoiceScope('personal');
      void onRefreshCloudStatus();
    } catch (err) {
      setDesignError(`保存云端音色失败：${formatApiError(err)}`);
    } finally {
      setSavingDesignId(null);
    }
  };

  const insertVocalEvent = (snippet: string) => {
    const el = textareaRef.current;
    if (!el) {
      onChangeNarrationText(`${narrationText}${narrationText ? ' ' : ''}${snippet}`);
      return;
    }
    const start = el.selectionStart ?? narrationText.length;
    const end = el.selectionEnd ?? narrationText.length;
    const before = narrationText.slice(0, start);
    const after = narrationText.slice(end);
    const nextText = `${before}${snippet}${after}`;
    onChangeNarrationText(nextText);
    const nextCaret = before.length + snippet.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const metering = useMemo(() => estimateCreditsClient(narrationText), [narrationText]);

  const disabledReason = useMemo(() => {
    if (cloudMode === 'recording') {
      return !selectedAudioId ? '请先选择一段已上传的真人录音' : null;
    }
    if (!cloudStatus?.loggedIn) {
      return '请先配置并校验 Breeze 云端 API Key';
    }
    if (!cloudStatus.readyToGenerate) {
      return cloudStatus.message || 'Breeze 云端账号当前不可用（余额或 Key 预算不足）';
    }
    if (!selectedVoiceId) {
      return '请先在云端音色库、音色设计或声音克隆中选定一个云端音色 (voice_id)';
    }
    if (!narrationText.trim()) {
      return '请输入口播文案';
    }
    if (
      cloudStatus.balance &&
      metering.credits > 0 &&
      cloudStatus.balance.balance < metering.credits
    ) {
      return `当前积分余额 (${cloudStatus.balance.balance}) 不足本次预估消耗 (${metering.credits} 积分)`;
    }
    return null;
  }, [cloudMode, selectedAudioId, cloudStatus, selectedVoiceId, narrationText, metering.credits]);

  const handleSubmit = () => {
    if (disabledReason) return;
    void onSynthesize({
      mode: cloudMode,
      voiceId: selectedVoiceId,
      voiceName: selectedVoiceName || selectedVoiceId,
      modelId,
      languageCode: languageCode || undefined,
      instructions: instructions.trim() || undefined,
      guidanceScale: instructions.trim() ? guidanceScale : 1.0,
      speed,
      volume,
      useSpeakerBoost,
      withTimestamps,
      paragraphPauseMs,
      normalizeLoudness,
      audioAssetId: cloudMode === 'recording' ? selectedAudioId : undefined,
    });
  };

  return (
    <div className="breeze-cloud-studio" data-testid="breeze-cloud-studio">
      {/* Unconfigured / Not Ready Banner */}
      {!cloudStatus?.readyToGenerate ? (
        <div
          className="diag-strip breeze-cloud-gate-banner"
          data-testid="breeze-cloud-gate-banner"
          role="status"
        >
          <div>
            <strong>
              {!cloudStatus?.loggedIn
                ? '尚未登录 BreezeBlue 云端 API'
                : 'BreezeBlue 云端账户暂不可用'}
            </strong>
            <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
              {cloudStatus?.message ||
                '配置 brz_ API Key 后即可免本地独显直接调用官方音色库、云端设计、方案 B 云端克隆与高保真合成。'}
            </div>
          </div>
          <div className="diag-actions">
            <button
              type="button"
              className="btn-glow btn-sm"
              data-testid="breeze-cloud-studio-open-drawer-btn"
              onClick={onOpenCloudDrawer}
            >
              前往配置 Breeze 云端
            </button>
          </div>
        </div>
      ) : null}

      {/* Cloud-Specific Mode Tabs */}
      <div className="glass-tabs" role="tablist" aria-label="Breeze 云端语音模式">
        {(
          [
            ['library', '云端音色库 (Voice Library)'],
            ['design', '云端音色设计 (Design)'],
            ['clone', '云端声音克隆 (方案 B)'],
            ['recording', '真人录音直用'],
          ] as const
        ).map(([mKey, label]) => (
          <button
            key={mKey}
            type="button"
            role="tab"
            data-testid={`breeze-cloud-tab-${mKey}`}
            aria-selected={cloudMode === mKey}
            className={`glass-tab ${cloudMode === mKey ? 'active' : ''}`}
            onClick={() => setCloudMode(mKey)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Mode 1: Official Voice Library + My Cloud Voices */}
      {cloudMode === 'library' ? (
        <div className="studio-block breeze-cloud-library-block" data-testid="breeze-cloud-library">
          <div className="field-head">
            <span className="field-label">
              BreezeBlue 线上音色库
              <span className="muted" style={{ marginLeft: 8, fontWeight: 500 }}>
                {voicesTotal > 0 ? `共 ${voicesTotal} 个可选音色` : '官方公共库 + 我的云端音色'}
              </span>
            </span>
            <div className="row" style={{ gap: 8 }}>
              <a
                className="heygen-link"
                href="https://breezeblue.ai/zh/app/voice-library"
                target="_blank"
                rel="noopener noreferrer"
              >
                打开网页版音色库 ↗
              </a>
              <button
                type="button"
                className="btn-glass btn-xs"
                disabled={voicesLoading || !cloudStatus?.loggedIn}
                onClick={() => void fetchVoices(true)}
              >
                {voicesLoading ? '刷新中...' : '刷新音色库'}
              </button>
            </div>
          </div>

          <div className="breeze-cloud-filter-bar">
            <div className="segment-switch" role="group" aria-label="音色来源筛选">
              {(
                [
                  ['default', '官方音色库'],
                  ['personal', '我的云端音色'],
                  ['all', '全部'],
                ] as const
              ).map(([sKey, sLabel]) => (
                <button
                  key={sKey}
                  type="button"
                  data-testid={`breeze-cloud-scope-${sKey}`}
                  className={voiceScope === sKey ? 'active' : ''}
                  onClick={() => setVoiceScope(sKey)}
                >
                  {sLabel}
                </button>
              ))}
            </div>

            <input
              type="search"
              className="glass-input breeze-cloud-search-input"
              data-testid="breeze-cloud-voice-search"
              placeholder="搜索音色名称、风格或 ID..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />

            <select
              className="glass-select select-sm"
              aria-label="筛选语种"
              value={filterLang}
              onChange={(e) => setFilterLang(e.target.value as 'zh' | 'en' | '')}
            >
              <option value="">全部语种</option>
              <option value="zh">中文 (zh)</option>
              <option value="en">英文 (en)</option>
            </select>

            <select
              className="glass-select select-sm"
              aria-label="筛选口音"
              value={filterAccent}
              onChange={(e) => setFilterAccent(e.target.value)}
            >
              {ACCENT_OPTIONS.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </select>

            <select
              className="glass-select select-sm"
              aria-label="筛选性别"
              value={filterGender}
              onChange={(e) => setFilterGender(e.target.value as '' | 'male' | 'female')}
            >
              <option value="">全部性别</option>
              <option value="female">女声</option>
              <option value="male">男声</option>
            </select>
          </div>

          {voicesError ? (
            <div className="kaikou-scene-err" role="alert">
              {voicesError}
            </div>
          ) : null}

          {!cloudStatus?.loggedIn ? (
            <div className="avatar-empty-state">
              请先完成 Breeze 云端 API Key 配置，即可在线浏览、试听并选用官方与个人音色库。
            </div>
          ) : voicesLoading && voices.length === 0 ? (
            <div className="avatar-empty-state">正在从 api.breeze.blue 加载音色库...</div>
          ) : voices.length === 0 ? (
            <div className="avatar-empty-state">
              当前筛选条件下暂无音色。可切换「官方音色库 / 全部」或清空关键词重试。
            </div>
          ) : (
            <div className="breeze-cloud-voice-grid" data-testid="breeze-cloud-voice-grid">
              {voices.map((v) => {
                const isSelected = selectedVoiceId === v.voiceId;
                const isPlaying = playingId === v.voiceId;
                const isPersonal = v.voiceType === 'personal' || v.origin === 'cloned' || v.origin === 'generated';
                return (
                  <div
                    key={v.voiceId}
                    role="button"
                    tabIndex={0}
                    data-testid={`breeze-cloud-voice-card-${v.voiceId}`}
                    className={`voice-bank-card breeze-cloud-voice-card ${isSelected ? 'is-selected' : ''} ${isPlaying ? 'is-playing' : ''}`}
                    onClick={() => handleSelectCloudVoice(v)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectCloudVoice(v);
                      }
                    }}
                  >
                    <div className="voice-card-top">
                      <div className="voice-card-identity">
                        <span className="voice-card-name" title={v.name}>
                          {v.name}
                        </span>
                        <span className="voice-card-scene">
                          {v.languageCode}
                          {v.gender ? ` · ${v.gender === 'female' ? '女' : v.gender === 'male' ? '男' : v.gender}` : ''}
                          {v.accent ? ` · ${v.accent}` : ''}
                        </span>
                      </div>
                      <div className="voice-card-controls">
                        {v.previewUrl ? (
                          <button
                            type="button"
                            className={`voice-card-icon-btn ${isPlaying ? 'is-playing' : ''}`}
                            title={isPlaying ? '暂停试听' : '试听官方样音'}
                            onClick={(e) => {
                              e.stopPropagation();
                              togglePlayUrl(v.voiceId, v.previewUrl);
                            }}
                          >
                            {isPlaying ? '⏸' : '▶'}
                          </button>
                        ) : null}
                        {isPersonal ? (
                          <button
                            type="button"
                            className="voice-card-icon-btn is-danger"
                            title={
                              confirmDeleteVoiceId === v.voiceId
                                ? '再次点击确认删除该云端音色'
                                : '删除此云端个人音色（释放槽位）'
                            }
                            aria-label={
                              confirmDeleteVoiceId === v.voiceId
                                ? `确认删除音色 ${v.name}`
                                : `删除音色 ${v.name}`
                            }
                            disabled={deletingVoiceId === v.voiceId}
                            onClick={(e) => void handleDeletePersonalCloudVoice(v, e)}
                          >
                            {confirmDeleteVoiceId === v.voiceId ? '确认' : '✕'}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <div className="voice-card-meta">
                      <span className="voice-card-excerpt" title={v.description || v.voiceId}>
                        {v.description || v.tone.join(' / ') || v.voiceId}
                      </span>
                      {isSelected ? (
                        <span className="voice-card-active-pill">已选用</span>
                      ) : (
                        <span className="voice-card-select-hint">点击选用</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Direct Voice ID paste helper */}
          <div className="breeze-cloud-manual-id-row">
            <input
              type="text"
              className="glass-input"
              placeholder="也可以直接粘贴从网页版 voice-library 复制的 voice_id（如 voc_xxx）..."
              value={manualVoiceIdInput}
              onChange={(e) => setManualVoiceIdInput(e.target.value)}
            />
            <button
              type="button"
              className="btn-glass btn-sm"
              disabled={!manualVoiceIdInput.trim()}
              onClick={handleApplyManualVoiceId}
            >
              应用 Voice ID
            </button>
          </div>
        </div>
      ) : null}

      {/* Mode 2: Cloud Voice Design (2-step preview -> save as voice_id) */}
      {cloudMode === 'design' ? (
        <div className="studio-block breeze-cloud-design-block" data-testid="breeze-cloud-design">
          <div className="field-head">
            <span className="field-label">
              云端音色设计（两步式：先生成预览 → 保存为云端音色）
            </span>
            <span className="muted">
              {typeof cloudStatus?.entitlements?.savedVoiceLimit === 'number'
                ? `保存后占用 1 个云端槽位（当前上限 ${cloudStatus.entitlements.savedVoiceLimit} 个）`
                : '保存后占用 1 个云端音色槽位（配置 API Key 后显示账号上限）'}
            </span>
          </div>

          <div className="preset-grid">
            {CLOUD_DESIGN_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`preset-chip ${designDesc === p.description ? 'active' : ''}`}
                onClick={() => {
                  setDesignDesc(p.description);
                  setDesignSampleText(p.sampleText);
                  setDesignLang(p.languageCode);
                }}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="heygen-form-grid">
            <label className="param-cell heygen-form-span2">
              <span>音色描述 (voice_description，3–500 字符)</span>
              <input
                type="text"
                className="glass-input"
                data-testid="breeze-cloud-design-desc"
                maxLength={500}
                value={designDesc}
                onChange={(e) => setDesignDesc(e.target.value)}
                placeholder="描述目标声音的性别、年龄、音色质感与风格..."
              />
            </label>

            <label className="param-cell heygen-form-span2">
              <span>试听样句 (text，3–500 字符，按 1 次样句计费)</span>
              <input
                type="text"
                className="glass-input"
                data-testid="breeze-cloud-design-sample"
                maxLength={500}
                value={designSampleText}
                onChange={(e) => setDesignSampleText(e.target.value)}
                placeholder="输入一句用于试听候选声线的短句..."
              />
            </label>

            <label className="param-cell">
              <span>生成候选数量</span>
              <select
                className="glass-select"
                value={designPreviewCount}
                onChange={(e) => setDesignPreviewCount(Number(e.target.value))}
              >
                <option value={1}>1 个候选</option>
                <option value={2}>2 个候选（不加收积分）</option>
                <option value={3}>3 个候选（不加收积分）</option>
              </select>
            </label>

            <label className="param-cell">
              <div className="param-cell-head">
                <span>设计引导强度</span>
                <span className="param-val">{designGuidance.toFixed(1)}</span>
              </div>
              <div className="slider-slot">
                <input
                  type="range"
                  className="glass-range"
                  min={1}
                  max={10}
                  step={0.5}
                  value={designGuidance}
                  onChange={(e) => setDesignGuidance(Number(e.target.value))}
                />
              </div>
            </label>
          </div>

          <div className="row" style={{ gap: 10, marginTop: 10 }}>
            <button
              type="button"
              className="btn-glow btn-sm"
              data-testid="breeze-cloud-design-generate-btn"
              disabled={designLoading || !cloudStatus?.readyToGenerate || !designDesc.trim()}
              onClick={() => void handleGenerateDesignPreviews()}
            >
              {designLoading ? '正在生成云端设计预览...' : '生成云端音色预览'}
            </button>
            <span className="muted" style={{ fontSize: 12 }}>
              官方规则：同一请求生成 1–3 个候选仅按 1 份样句字数计费。
            </span>
          </div>

          {designError ? (
            <div className="kaikou-scene-err" role="alert" style={{ marginTop: 10 }}>
              {designError}
            </div>
          ) : null}

          {designPreviews.length > 0 ? (
            <div className="breeze-cloud-design-results" data-testid="breeze-cloud-design-results">
              <div className="breeze-cloud-manual-id-row" style={{ marginBottom: 8 }}>
                <input
                  type="text"
                  className="glass-input"
                  value={designSaveName}
                  onChange={(e) => setDesignSaveName(e.target.value)}
                  placeholder="输入要保存的云端音色名称..."
                />
              </div>
              <div className="kaikou-blind-grid">
                {designPreviews.map((p, idx) => (
                  <div key={p.generatedVoiceId} className="kaikou-blind-card">
                    <div className="kaikou-blind-head">
                      <strong>设计候选 #{idx + 1}</strong>
                      <span className="muted">
                        {p.durationSecs ? `${p.durationSecs.toFixed(1)}s` : p.generatedVoiceId}
                      </span>
                    </div>
                    {p.audioDataUrl ? (
                      <audio controls src={p.audioDataUrl} className="step3-mini-audio" />
                    ) : null}
                    <div className="kaikou-blind-actions">
                      <button
                        type="button"
                        className="btn-glow btn-xs"
                        data-testid={`breeze-cloud-save-design-${idx}`}
                        disabled={Boolean(savingDesignId)}
                        onClick={() => void handleSaveDesignPreview(p, idx)}
                      >
                        {savingDesignId === p.generatedVoiceId
                          ? '正在保存...'
                          : '保存为云端音色并使用'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Mode 3: Cloud Voice Clone (Scheme B via KaikouCloneWizard) */}
      {cloudMode === 'clone' ? (
        <KaikouCloneWizard
          variant="clone"
          engine="breeze-api"
          projectId={projectId}
          audioAssets={audioAssets}
          avatarProfiles={avatarProfiles}
          activeAvatarProfile={activeAvatarProfile}
          selectedRefAssetId={refAudioAssetId}
          selectedCloudVoiceId={selectedVoiceId}
          onSelectRef={onSelectRef}
          onSelectCloudVoice={(cid, name, previewUrl) => {
            setSelectedVoiceId(cid);
            setSelectedVoiceName(name);
            setSelectedVoicePreviewUrl(previewUrl);
          }}
          onCloudVoicesChanged={() => {
            void onRefreshCloudStatus();
          }}
          onClearRef={onClearRef}
          onAssetsChanged={onAssetsChanged}
          onProfileUpdated={onProfileUpdated}
          onActiveVoiceMetaChange={onActiveVoiceMetaChange}
        />
      ) : null}

      {/* Mode 4: Uploaded Recording Direct Align */}
      {cloudMode === 'recording' ? (
        <div className="studio-block">
          <div className="field-head">
            <span className="field-label">选择已上传真人录音</span>
          </div>
          <select
            className="glass-select"
            style={{ width: '100%' }}
            value={selectedAudioId}
            onChange={(e) => onChangeSelectedAudioId(e.target.value)}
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

      {/* Active Cloud Voice Summary + Optional Direction Instructions */}
      {cloudMode !== 'recording' ? (
        <div className="studio-block direction-block">
          <div className="breeze-cloud-active-voice-strip" data-testid="breeze-cloud-active-voice">
            <div>
              <span className="muted" style={{ fontSize: 12 }}>当前云端合成音色：</span>
              <strong style={{ marginLeft: 6 }}>
                {selectedVoiceName || selectedVoiceId || '尚未选定云端音色'}
              </strong>
              {selectedVoiceId ? (
                <code style={{ marginLeft: 8, fontSize: 11 }}>{selectedVoiceId}</code>
              ) : null}
            </div>
            {selectedVoicePreviewUrl ? (
              <button
                type="button"
                className="btn-glass btn-xs"
                onClick={() => togglePlayUrl('active-voice', selectedVoicePreviewUrl)}
              >
                {playingId === 'active-voice' ? '暂停试听' : '试听当前音色'}
              </button>
            ) : null}
          </div>

          <div className="field-head" style={{ marginTop: 10 }}>
            <span className="field-label">
              演绎与情绪导演指令（可选 · 云端原生 instructions）
            </span>
            {instructions.trim() ? (
              <button
                type="button"
                className="btn-link-subtle"
                onClick={() => setInstructions('')}
              >
                清空（原声朗读）
              </button>
            ) : (
              <span className="muted">留空则按所选音色自然朗读</span>
            )}
          </div>
          <div className="preset-grid">
            {CLOUD_DIRECTION_PRESETS.map((p) => {
              const isActive = instructions === p.instruction;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`preset-chip ${isActive ? 'active' : ''}`}
                  onClick={() => setInstructions(isActive ? '' : p.instruction)}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
          <input
            className="glass-input"
            style={{ width: '100%' }}
            data-testid="breeze-cloud-instructions-input"
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="输入情绪、语气或节奏演绎指令（与文案同语种；留空则原声自然朗读）..."
          />
        </div>
      ) : null}

      {/* Script Composer */}
      <div className="script-composer">
        <div className="script-toolbar">
          <span className="field-label">
            口播文案{' '}
            <span className="muted">
              ({metering.chars} 字 · 预估消耗 {metering.credits} 积分)
            </span>
          </span>
          {cloudMode !== 'recording' ? (
            <div className="event-chip-group" aria-label="插入云端官方副语言标签">
              {CLOUD_VOCAL_EVENTS_ZH.map((ev) => (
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
              {CLOUD_VOCAL_EVENTS_EN.map((ev) => (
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
              {CLOUD_PAUSE_TAGS.map((pt) => (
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
          data-testid="breeze-cloud-script-textarea"
          value={narrationText}
          onChange={(e) => onChangeNarrationText(e.target.value)}
          placeholder="输入口播文案（单次超 1000 字符会自动按标点分片无缝拼接；中文标签 [笑]/[叹气]/[清嗓]，英文 (laughs)/(sighs)）"
        />
      </div>

      {/* 100% Real Cloud Parameters (Zero fake GPU decoding knobs!) */}
      {cloudMode !== 'recording' ? (
        <>
          <div className="rhythm-dock" aria-label="云端语音核心参数">
            <label className="param-cell">
              <span>云端模型 (model_id)</span>
              <select
                className="glass-select"
                data-testid="breeze-cloud-studio-model"
                value={modelId}
                onChange={(e) => setModelId(e.target.value as BreezeCloudModelId)}
              >
                <option value="breeze-tts-2">breeze-tts-2 (中英旗舰)</option>
                <option value="breeze-tts-2-multilingual">
                  breeze-tts-2-multilingual (51 语种)
                </option>
              </select>
            </label>

            <label className="param-cell">
              <div className="param-cell-head">
                <span>精准倍速 (云端保音高)</span>
                <span className="param-val">{speed.toFixed(2)}×</span>
              </div>
              <div className="slider-slot">
                <input
                  className="glass-range"
                  type="range"
                  min={0.5}
                  max={2.0}
                  step={0.05}
                  value={speed}
                  onChange={(e) => setSpeed(Number(e.target.value))}
                />
              </div>
            </label>

            <label className="param-cell">
              <div className="param-cell-head">
                <span>引导强度 (guidance_scale)</span>
                <span className="param-val">
                  {instructions.trim() ? guidanceScale.toFixed(1) : '1.0 (无指令)'}
                </span>
              </div>
              <div className="slider-slot">
                <input
                  className="glass-range"
                  type="range"
                  min={1.0}
                  max={10.0}
                  step={0.5}
                  disabled={!instructions.trim()}
                  value={instructions.trim() ? guidanceScale : 1.0}
                  onChange={(e) => setGuidanceScale(Number(e.target.value))}
                />
              </div>
            </label>

            <label className="param-cell">
              <div className="param-cell-head">
                <span>音量倍率 (volume)</span>
                <span className="param-val">{Math.round(volume * 100)}%</span>
              </div>
              <div className="slider-slot">
                <input
                  className="glass-range"
                  type="range"
                  min={0.5}
                  max={1.8}
                  step={0.05}
                  value={volume}
                  onChange={(e) => setVolume(Number(e.target.value))}
                />
              </div>
            </label>
          </div>

          <div className="param-grid breeze-cloud-param-grid">
            <label className="param-cell">
              <span>语种提示 (language_code)</span>
              <select
                className="glass-select"
                value={languageCode}
                onChange={(e) => setLanguageCode(e.target.value)}
              >
                <option value="zh">中文 (zh)</option>
                <option value="en">英文 (en)</option>
                <option value="">自动识别</option>
              </select>
            </label>

            <div className="param-cell">
              <div className="param-cell-head">
                <span>音色保真增强</span>
                <span className="param-val">Speaker Boost</span>
              </div>
              <button
                type="button"
                className={`toggle-pill-btn ${useSpeakerBoost ? 'active' : ''}`}
                aria-pressed={useSpeakerBoost}
                onClick={() => setUseSpeakerBoost((v) => !v)}
              >
                <span className={`dot ${useSpeakerBoost ? 'online' : 'offline'}`} />
                {useSpeakerBoost ? '已开启' : '已关闭'}
              </button>
            </div>

            <div className="param-cell">
              <div className="param-cell-head">
                <span>词级精准字幕</span>
                <span className="param-val">Timestamps</span>
              </div>
              <button
                type="button"
                className={`toggle-pill-btn ${withTimestamps ? 'active' : ''}`}
                aria-pressed={withTimestamps}
                onClick={() => setWithTimestamps((v) => !v)}
              >
                <span className={`dot ${withTimestamps ? 'online' : 'offline'}`} />
                {withTimestamps ? '已开启' : '已关闭'}
              </button>
            </div>

            <label className="param-cell">
              <div className="param-cell-head">
                <span>换行停顿 / -16 LUFS</span>
                <span className="param-val">
                  {paragraphPauseMs === 0 ? '无停顿' : `${paragraphPauseMs}ms`}
                </span>
              </div>
              <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input
                  className="glass-range"
                  style={{ flex: 1 }}
                  type="range"
                  min={0}
                  max={1500}
                  step={50}
                  value={paragraphPauseMs}
                  onChange={(e) => setParagraphPauseMs(Number(e.target.value))}
                />
                <button
                  type="button"
                  className={`btn-glass btn-xs ${normalizeLoudness ? 'active' : ''}`}
                  onClick={() => setNormalizeLoudness((v) => !v)}
                  title="广播级 -16 LUFS 响度均衡"
                >
                  {normalizeLoudness ? 'LUFS开' : 'LUFS关'}
                </button>
              </div>
            </label>
          </div>

          <div className="breeze-cloud-honest-note muted">
            云端模式已自动隐藏本地 GPU 独占解码参数（Temperature / Top-K / Top-P / Seed 等，官方云端 API 不接受这些字段），仅保留 100% 真实生效的云端参数。
          </div>
        </>
      ) : null}

      {/* Action Bar with Live Credit Preflight */}
      <div className="action-bar">
        <div className="action-bar-info">
          {disabledReason ? (
            <span className="hint-warn">{disabledReason}</span>
          ) : (
            <span>
              {cloudMode === 'recording'
                ? '就绪 · 按真人音频时长对齐字幕'
                : `就绪 · Breeze 云端 API · 本次约 ${metering.credits} 积分（余额 ${cloudStatus?.balance?.balance ?? '-'} 积分）`}
            </span>
          )}
        </div>

        <div className="action-bar-buttons">
          <button
            type="button"
            className="btn-glass"
            onClick={onOpenCloudDrawer}
          >
            账号与余额
          </button>
          <button
            type="button"
            className="btn-glow"
            data-testid="breeze-cloud-synthesize-btn"
            disabled={Boolean(busy) || Boolean(disabledReason)}
            onClick={handleSubmit}
          >
            {isSynthesizing
              ? '正在云端合成语音...'
              : cloudMode === 'recording'
                ? '对齐真人录音'
                : '生成 Breeze 云端主旁白'}
          </button>
        </div>
      </div>
    </div>
  );
};
