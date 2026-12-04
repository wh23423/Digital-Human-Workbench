import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AvatarProfileRecord } from '@dh/shared';
import {
  type AssetWithPreview,
  type KaikouAuditionCandidate,
  type KaikouCleanRefResponse,
  type SavedClonedVoice,
  deleteSavedVoice,
  exportSavedVoice,
  formatApiError,
  importSavedVoicePack,
  kaikouCleanRef,
  kaikouCleanupCloudAudition,
  kaikouRunAudition,
  listSavedVoices,
  saveClonedVoice,
  syncSavedVoiceToBreezeCloud,
  uploadAssetFile,
} from '../api.js';

export interface SelectedClonedVoiceMeta {
  id: string;
  name: string;
  sceneLabel?: string;
  refAssetId: string;
  refText: string;
  previewUrl: string | null;
  breezeCloudVoiceId?: string | null;
}

export interface KaikouCloneWizardProps {
  variant?: 'clone' | 'direction';
  engine?: 'breeze-local' | 'breeze-api';
  projectId: string;
  audioAssets: AssetWithPreview[];
  avatarProfiles: AvatarProfileRecord[];
  activeAvatarProfile: AvatarProfileRecord | null;
  selectedRefAssetId?: string;
  selectedCloudVoiceId?: string;
  onSelectRef: (assetId: string, refText: string, cloudVoiceId?: string | null) => void;
  onSelectCloudVoice?: (cloudVoiceId: string, name: string, previewUrl: string | null) => void;
  onCloudVoicesChanged?: () => void;
  onClearRef?: () => void;
  onAssetsChanged: () => Promise<void> | void;
  onProfileUpdated?: (profile: AvatarProfileRecord) => void;
  onActiveVoiceMetaChange?: (meta: SelectedClonedVoiceMeta | null) => void;
}

interface SceneSlotState {
  key: 'chat' | 'explain' | 'en_num';
  label: string;
  toneTitle: string;
  hint: string;
  text: string;
  assetId: string;
  previewUrl: string | null;
  report: KaikouCleanRefResponse['report'] | null;
  busy: boolean;
  error: string | null;
}

const INITIAL_SCENES: SceneSlotState[] = [
  {
    key: 'chat',
    label: '日常聊天',
    toneTitle: '放松自然 · 像跟朋友聊天',
    hint: '不要播音腔，把「嗯」「啊」「吧」自然地带出来，按下录音后停 1 秒再开口。',
    text: '上周末我去菜市场，本来就想买两根黄瓜，谁知道一进门就看见草莓特别新鲜，又红又大。我没忍住，拎了一大盒回来。回家一尝，嗯，确实挺甜的，就是价钱有点吓人啊，下回我还是先问问价吧。',
    assetId: '',
    previewUrl: null,
    report: null,
    busy: false,
    error: null,
  },
  {
    key: 'explain',
    label: '知识讲解',
    toneTitle: '平稳清楚 · 条理分明',
    hint: '像面对面给朋友讲清一个原理，语速平稳，吐字清楚，句尾自然收住。',
    text: '冬天的早上，窗户的玻璃上经常会起一层水雾。原因其实很简单，屋里的空气又暖又潮，碰到冰凉的玻璃，就凝成了细小的水珠。想让它少一些，白天可以开窗通通风，让屋里的湿度低一点。',
    assetId: '',
    previewUrl: null,
    report: null,
    busy: false,
    error: null,
  },
  {
    key: 'en_num',
    label: '中英数字',
    toneTitle: '技术分享 · 英文与数字自然衔接',
    hint: '英文名按你平时的习惯自然念即可，4K 念「四 K」，不用刻意放慢。',
    text: '我剪视频一般用 Final Cut，偶尔也开 Premiere。一条十分钟的视频，素材大概有三十多个 G，导出 4K 要等半个小时。字幕我先在 Excel 里排好，再写一个 Python 小脚本，一次全部导进去。',
    assetId: '',
    previewUrl: null,
    report: null,
    busy: false,
    error: null,
  },
];

const DEFAULT_AUDITION_SCRIPT =
  '最近很多朋友问我，做一条 1080P 的数字人视频到底难不难？其实拆开看，真没那么玄乎。只要把脚本写成人话，声音别带播音腔，再用 Python 把渲染流程串起来，十分钟就能跑完一条成片，效果还挺自然的。';

const IconMic: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="9" y="2" width="6" height="12" rx="3" />
    <path d="M5 10a7 7 0 0 0 14 0" />
    <path d="M12 19v3M8 22h8" />
  </svg>
);

const IconStop: React.FC = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <rect x="5" y="5" width="14" height="14" rx="2.5" />
  </svg>
);

const IconCheck: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

const IconPlay: React.FC = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M6.5 4.8a1 1 0 0 1 1.52-.85l11.2 7.2a1 1 0 0 1 0 1.7l-11.2 7.2A1 1 0 0 1 6.5 19.2V4.8Z" />
  </svg>
);

const IconPause: React.FC = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <rect x="6" y="4.5" width="4.2" height="15" rx="1.2" />
    <rect x="13.8" y="4.5" width="4.2" height="15" rx="1.2" />
  </svg>
);

const IconTrash: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6h18" />
    <path d="M8 6V4.5A1.5 1.5 0 0 1 9.5 3h5A1.5 1.5 0 0 1 16 4.5V6" />
    <path d="M6.5 6l1 13.5A1.5 1.5 0 0 0 9 21h6a1.5 1.5 0 0 0 1.5-1.5L17.5 6" />
  </svg>
);

const IconPlus: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
);

const IconDownloadVoice: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

export const KaikouCloneWizard: React.FC<KaikouCloneWizardProps> = ({
  variant = 'clone',
  engine = 'breeze-api',
  projectId,
  avatarProfiles,
  activeAvatarProfile,
  selectedRefAssetId = '',
  selectedCloudVoiceId = '',
  onSelectRef,
  onSelectCloudVoice,
  onCloudVoicesChanged,
  onClearRef,
  onAssetsChanged,
  onProfileUpdated,
  onActiveVoiceMetaChange,
}) => {
  const isCloudEngine = engine === 'breeze-api';
  const [modalOpen, setModalOpen] = useState(false);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [savedVoices, setSavedVoices] = useState<SavedClonedVoice[]>([]);
  const [activeVoiceId, setActiveVoiceId] = useState<string>('');
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const [syncingVoiceId, setSyncingVoiceId] = useState<string | null>(null);
  const [exportingVoiceId, setExportingVoiceId] = useState<string | null>(null);
  const [importingVoicePack, setImportingVoicePack] = useState(false);
  const [bankError, setBankError] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  // Modal state
  const [scenes, setScenes] = useState<SceneSlotState[]>(INITIAL_SCENES);
  const [activeSceneKey, setActiveSceneKey] = useState<SceneSlotState['key']>('chat');
  const [useWpe, setUseWpe] = useState(false);
  const [skipDsp, setSkipDsp] = useState(false);
  const [batchUploading, setBatchUploading] = useState(false);
  const [micPermission, setMicPermission] = useState<'idle' | 'granted' | 'denied'>('idle');
  const [micError, setMicError] = useState<string | null>(null);
  const [recordingKey, setRecordingKey] = useState<SceneSlotState['key'] | null>(null);
  const [recordSec, setRecordSec] = useState(0);
  const [micLevel, setMicLevel] = useState(0);

  // Step 2: Clone Audition
  const [auditionText, setAuditionText] = useState(DEFAULT_AUDITION_SCRIPT);
  const [auditionRunning, setAuditionRunning] = useState(false);
  const [candidates, setCandidates] = useState<KaikouAuditionCandidate[]>([]);
  const [pickedCandidate, setPickedCandidate] = useState<KaikouAuditionCandidate | null>(null);

  // Step 3: Save Voice
  const [voiceName, setVoiceName] = useState('');
  const [bindProfileId, setBindProfileId] = useState('');
  const [savingVoice, setSavingVoice] = useState(false);
  const [modalNotice, setModalNotice] = useState<{ tone: 'ok' | 'err' | 'info'; text: string } | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const refreshSavedVoices = useCallback(async () => {
    try {
      const res = await listSavedVoices(projectId);
      setSavedVoices(res.voices);
    } catch {
      // ignore
    }
  }, [projectId]);

  useEffect(() => {
    void refreshSavedVoices();
  }, [refreshSavedVoices]);

  // Keep active selection synchronized with parent's selectedRefAssetId; auto-pick first saved voice if none selected
  useEffect(() => {
    if (savedVoices.length === 0) {
      if (activeVoiceId) setActiveVoiceId('');
      onActiveVoiceMetaChange?.(null);
      return;
    }
    const matched = selectedRefAssetId
      ? savedVoices.find((v) => v.refAssetId === selectedRefAssetId)
      : undefined;
    if (matched) {
      if (activeVoiceId !== matched.id) setActiveVoiceId(matched.id);
      onActiveVoiceMetaChange?.({
        id: matched.id,
        name: matched.name,
        sceneLabel: matched.sceneLabel,
        refAssetId: matched.refAssetId,
        refText: matched.refText,
        previewUrl: matched.auditionAudioUrl || matched.refAudioUrl || null,
      });
    } else if (!selectedRefAssetId) {
      const first = savedVoices[0];
      setActiveVoiceId(first.id);
      onSelectRef(first.refAssetId, first.refText);
      onActiveVoiceMetaChange?.({
        id: first.id,
        name: first.name,
        sceneLabel: first.sceneLabel,
        refAssetId: first.refAssetId,
        refText: first.refText,
        previewUrl: first.auditionAudioUrl || first.refAudioUrl || null,
      });
    } else {
      if (activeVoiceId) setActiveVoiceId('');
      onActiveVoiceMetaChange?.(null);
    }
  }, [savedVoices, selectedRefAssetId]);

  useEffect(() => {
    return () => {
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (activeAvatarProfile) {
      setBindProfileId(activeAvatarProfile.id);
    } else if (avatarProfiles[0] && !bindProfileId) {
      setBindProfileId(avatarProfiles[0].id);
    }
  }, [activeAvatarProfile, avatarProfiles, bindProfileId]);

  const releaseMic = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void audioCtxRef.current?.close();
    audioCtxRef.current = null;
    setRecordingKey(null);
    setMicLevel(0);
  }, []);

  useEffect(() => {
    return () => releaseMic();
  }, [releaseMic]);

  const updateScene = (key: SceneSlotState['key'], patch: Partial<SceneSlotState>) => {
    setScenes((prev) => prev.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  };

  const ensureMicStream = async (): Promise<MediaStream | null> => {
    if (streamRef.current && streamRef.current.active) {
      setMicPermission('granted');
      return streamRef.current;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicPermission('denied');
      setMicError('当前窗口不支持麦克风权限，请用 Chrome 打开 http://127.0.0.1:3001/ 或使用下方上传音频。');
      return null;
    }
    setMicError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      streamRef.current = stream;
      setMicPermission('granted');

      // Start live volume meter
      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!streamRef.current) return;
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i += 1) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        setMicLevel(Math.min(100, Math.round(Math.sqrt(sum / buf.length) * 320)));
        rafRef.current = window.requestAnimationFrame(tick);
      };
      rafRef.current = window.requestAnimationFrame(tick);
      return stream;
    } catch (err) {
      setMicPermission('denied');
      setMicError(
        `麦克风授权失败：${err instanceof Error ? err.message : String(err)}（请在浏览器地址栏左侧允许麦克风权限）`,
      );
      return null;
    }
  };

  const cleanUploadedAudio = async (
    key: SceneSlotState['key'],
    rawAsset: { id: string; previewUrl: string | null },
    sceneLabel: string,
    bypassDsp = false,
  ) => {
    if (bypassDsp) {
      updateScene(key, {
        assetId: rawAsset.id,
        previewUrl: rawAsset.previewUrl,
        report: null,
        busy: false,
        error: null,
      });
      await onAssetsChanged();
      setModalNotice({
        tone: 'ok',
        text: `「${sceneLabel}」已直接载入精修参考音频（已跳过二次 DSP 处理）。`,
      });
      return;
    }
    updateScene(key, { busy: true, error: null });
    try {
      const cleaned = await kaikouCleanRef({
        projectId,
        assetId: rawAsset.id,
        sceneLabel,
        wpe: useWpe,
      });
      updateScene(key, {
        assetId: cleaned.asset.id,
        previewUrl: cleaned.asset.previewUrl,
        report: cleaned.report,
        busy: false,
      });
      await onAssetsChanged();
      setModalNotice({
        tone: cleaned.report.qualityPass ? 'ok' : 'info',
        text: `「${sceneLabel}」录音已自动精修完成（${cleaned.report.after.durationSec}s · 信噪比 ${cleaned.report.after.snrDb} dB）。`,
      });
    } catch (err) {
      const msg = formatApiError(err);
      // Graceful fallback on clean machines without Python DSP: bind uploaded audio directly
      if (msg.includes('未安装 Python') || msg.includes('KAIKOU_DSP_NOT_INSTALLED')) {
        updateScene(key, {
          assetId: rawAsset.id,
          previewUrl: rawAsset.previewUrl,
          report: null,
          busy: false,
          error: null,
        });
        await onAssetsChanged();
        setModalNotice({
          tone: 'info',
          text: `本机未安装 Python DSP 精修依赖，「${sceneLabel}」已自动回退为直接使用原音频，不影响声音克隆。`,
        });
        return;
      }
      updateScene(key, { busy: false, error: msg });
    }
  };

  const handleToggleRecord = async (scene: SceneSlotState) => {
    if (recordingKey === scene.key) {
      if (timerRef.current !== null) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        recorderRef.current.stop();
      }
      return;
    }

    const stream = await ensureMicStream();
    if (!stream) return;

    updateScene(scene.key, { error: null });
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : '';
    const recorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream);
    recorderRef.current = recorder;
    chunksRef.current = [];

    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunksRef.current.push(ev.data);
    };

    recorder.onstop = async () => {
      setRecordingKey(null);
      const blob = new Blob(chunksRef.current, {
        type: recorder.mimeType || 'audio/webm',
      });
      if (blob.size < 1024) {
        updateScene(scene.key, { error: '录音过短或未录到声音，请重试。' });
        return;
      }
      const ext = (recorder.mimeType || '').includes('mp4') ? 'm4a' : 'webm';
      const file = new File([blob], `voice_${scene.key}_${Date.now()}.${ext}`, {
        type: blob.type || 'audio/webm',
      });
      updateScene(scene.key, { busy: true, error: null });
      try {
        const up = await uploadAssetFile(projectId, 'audio', file);
        await cleanUploadedAudio(scene.key, up, scene.label, skipDsp);
      } catch (err) {
        updateScene(scene.key, { busy: false, error: formatApiError(err) });
      }
    };

    setRecordingKey(scene.key);
    setRecordSec(0);
    const started = Date.now();
    timerRef.current = window.setInterval(() => {
      setRecordSec((Date.now() - started) / 1000);
    }, 100);
    recorder.start(250);
  };

  const handleUploadLocalForScene = async (
    scene: SceneSlotState,
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    updateScene(scene.key, { busy: true, error: null });
    try {
      const up = await uploadAssetFile(projectId, 'audio', file);
      const looksPreCleaned =
        skipDsp || /^ref\.wav$/i.test(file.name) || file.name.startsWith('kaikou精修_');
      await cleanUploadedAudio(scene.key, up, scene.label, looksPreCleaned);
    } catch (err) {
      updateScene(scene.key, { busy: false, error: formatApiError(err) });
    }
  };

  const inferSceneKeyFromName = (
    fileName: string,
  ): SceneSlotState['key'] | null => {
    const lower = fileName.toLowerCase();
    if (lower.includes('chat') || lower.includes('s2') || lower.includes('日常') || lower.includes('聊天')) {
      return 'chat';
    }
    if (lower.includes('explain') || lower.includes('s1') || lower.includes('讲解') || lower.includes('知识')) {
      return 'explain';
    }
    if (lower.includes('en_num') || lower.includes('s3') || lower.includes('中英') || lower.includes('数字')) {
      return 'en_num';
    }
    return null;
  };

  const handleBatchUploadScenes = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const allFiles = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (allFiles.length === 0) return;

    setBatchUploading(true);
    setModalNotice(null);
    try {
      const audioFiles: File[] = [];
      const textByScene: Partial<Record<SceneSlotState['key'], string>> = {};

      for (const f of allFiles) {
        const lower = f.name.toLowerCase();
        if (lower.endsWith('.json')) {
          try {
            const parsed = JSON.parse(await f.text()) as {
              refs?: Array<{ key?: string; label?: string; text?: string }>;
            };
            for (const ref of parsed.refs || []) {
              const sk =
                inferSceneKeyFromName(ref.key || '') ||
                inferSceneKeyFromName(ref.label || '');
              if (sk && ref.text?.trim()) {
                textByScene[sk] = ref.text.trim();
              }
            }
          } catch {
            // ignore non-summary json
          }
        } else if (lower.endsWith('.txt')) {
          const sk = inferSceneKeyFromName(f.name);
          const content = (await f.text()).trim();
          if (sk && content) {
            textByScene[sk] = content;
          }
        } else if (
          f.type.startsWith('audio/') ||
          /\.(wav|mp3|m4a|flac|ogg|webm)$/i.test(lower)
        ) {
          audioFiles.push(f);
        }
      }

      // Apply any imported transcripts first
      for (const [sk, txt] of Object.entries(textByScene)) {
        if (txt) {
          updateScene(sk as SceneSlotState['key'], { text: txt });
        }
      }

      if (audioFiles.length === 0) {
        setModalNotice({
          tone: 'info',
          text:
            Object.keys(textByScene).length > 0
              ? `已导入 ${Object.keys(textByScene).length} 份逐字稿，请继续选择音频文件。`
              : '未在所选文件中检测到音频文件（WAV / MP3 / M4A）。',
        });
        return;
      }

      const assigned = new Map<SceneSlotState['key'], File>();
      const unassigned: File[] = [];
      for (const f of audioFiles.slice(0, 3)) {
        const guessed = inferSceneKeyFromName(f.name);
        if (guessed && !assigned.has(guessed)) {
          assigned.set(guessed, f);
        } else {
          unassigned.push(f);
        }
      }
      const slotOrder: SceneSlotState['key'][] = ['chat', 'explain', 'en_num'];
      for (const f of unassigned) {
        const freeSlot = slotOrder.find((k) => !assigned.has(k));
        if (freeSlot) assigned.set(freeSlot, f);
      }

      let loadedCount = 0;
      for (const [slotKey, file] of assigned.entries()) {
        const slot = scenes.find((s) => s.key === slotKey);
        if (!slot) continue;
        updateScene(slotKey, { busy: true, error: null });
        try {
          const up = await uploadAssetFile(projectId, 'audio', file);
          const bypass =
            skipDsp || /^ref\.wav$/i.test(file.name) || file.name.startsWith('kaikou精修_');
          await cleanUploadedAudio(slotKey, up, slot.label, bypass);
          loadedCount += 1;
        } catch (err) {
          updateScene(slotKey, { busy: false, error: formatApiError(err) });
        }
      }

      setModalNotice({
        tone: 'ok',
        text: `已批量导入 ${loadedCount} 段情景参考音频（共支持 3 段情景），可直接点击下方「下一步：开始克隆试听」。`,
      });
    } finally {
      setBatchUploading(false);
    }
  };

  const readyScenes = scenes.filter((s) => s.assetId && s.text.trim());
  const currentScene = scenes.find((s) => s.key === activeSceneKey) ?? scenes[0];

  const cleanupPendingTempCloudVoices = useCallback(
    async (keepCloudVoiceId?: string | null) => {
      const toDelete = candidates
        .map((c) => c.cloudVoiceId)
        .filter(
          (id): id is string =>
            Boolean(id) && id !== keepCloudVoiceId,
        );
      if (toDelete.length === 0) return;
      try {
        await kaikouCleanupCloudAudition(toDelete);
      } catch {
        // non-fatal best-effort cleanup
      }
    },
    [candidates],
  );

  const handleRunCloneAudition = async () => {
    if (readyScenes.length === 0) {
      setModalNotice({ tone: 'err', text: '请先至少录制 1 段参考音频。' });
      return;
    }
    releaseMic();
    // Clean up any leftover temp cloud voices from a previous audition run before starting a new one
    if (isCloudEngine && candidates.some((c) => c.cloudVoiceId)) {
      await cleanupPendingTempCloudVoices(null);
    }
    setStep(2);
    setAuditionRunning(true);
    setModalNotice(null);
    setCandidates([]);
    setPickedCandidate(null);
    try {
      const res = await kaikouRunAudition({
        projectId,
        engine: isCloudEngine ? 'breeze-api' : 'breeze-local',
        languageCode: 'zh',
        refs: readyScenes.map((s) => ({
          sceneKey: s.key,
          label: s.label,
          assetId: s.assetId,
          refText: s.text.trim(),
        })),
        auditionText: auditionText.trim() || undefined,
      });
      setCandidates(res.candidates);
      await onAssetsChanged();
      setModalNotice({
        tone: 'ok',
        text: isCloudEngine
          ? `已按方案 B 云端克隆出 ${res.candidates.length} 个同文案盲听版本；选定并保存后将自动删除落选的临时云端音色，不占多余槽位。`
          : `已克隆出 ${res.candidates.length} 个试听版本，请试听并选出最像你的一版。`,
      });
    } catch (err) {
      setModalNotice({ tone: 'err', text: formatApiError(err) });
    } finally {
      setAuditionRunning(false);
    }
  };

  const handleSelectCandidateForSave = (cand: KaikouAuditionCandidate) => {
    setPickedCandidate(cand);
    if (!voiceName.trim()) {
      setVoiceName(`我的音色 · ${cand.sceneLabel}`);
    }
    setStep(3);
  };

  const handleSaveFinalVoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pickedCandidate) return;
    if (!voiceName.trim()) {
      setModalNotice({ tone: 'err', text: '请填写要保存的音色名称。' });
      return;
    }
    setSavingVoice(true);
    setModalNotice(null);
    try {
      const discardCloudVoiceIds = candidates
        .map((c) => c.cloudVoiceId)
        .filter(
          (id): id is string =>
            Boolean(id) && id !== pickedCandidate.cloudVoiceId,
        );
      const sceneRefsPayload = readyScenes.map((sc) => {
        const matchedCand = candidates.find((c) => c.sceneKey === sc.key);
        return {
          sceneKey: sc.key,
          label: sc.label,
          refAssetId: sc.assetId,
          refText: sc.text.trim(),
          auditionAssetId: matchedCand?.auditionAssetId ?? null,
          breezeCloudVoiceId:
            matchedCand?.cloudVoiceId === pickedCandidate.cloudVoiceId
              ? matchedCand?.cloudVoiceId ?? null
              : null,
        };
      });

      const res = await saveClonedVoice({
        projectId,
        name: voiceName.trim(),
        sceneLabel: pickedCandidate.sceneLabel,
        refAssetId: pickedCandidate.refAssetId,
        refText: pickedCandidate.refText,
        auditionAssetId: pickedCandidate.auditionAssetId,
        avatarProfileId: bindProfileId || null,
        breezeCloudVoiceId: pickedCandidate.cloudVoiceId ?? null,
        discardCloudVoiceIds: discardCloudVoiceIds.length > 0 ? discardCloudVoiceIds : undefined,
        sceneRefs: sceneRefsPayload,
      });
      await refreshSavedVoices();
      await onAssetsChanged();
      setActiveVoiceId(res.voice.id);
      onSelectRef(res.voice.refAssetId, res.voice.refText, res.voice.breezeCloudVoiceId);
      if (res.voice.breezeCloudVoiceId) {
        onSelectCloudVoice?.(
          res.voice.breezeCloudVoiceId,
          res.voice.name,
          pickedCandidate.audioUrl || null,
        );
        onCloudVoicesChanged?.();
      }
      if (res.updatedProfile) {
        onProfileUpdated?.(res.updatedProfile);
      }
      setCandidates([]);
      setPickedCandidate(null);
      setModalOpen(false);
      setStep(1);
      setVoiceName('');
    } catch (err) {
      setModalNotice({ tone: 'err', text: `保存音色失败：${formatApiError(err)}` });
    } finally {
      setSavingVoice(false);
    }
  };

  const stopPreviewAudio = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.currentTime = 0;
      previewAudioRef.current = null;
    }
    setPlayingVoiceId(null);
  }, []);

  const handleTogglePreview = (v: SavedClonedVoice, e: React.MouseEvent) => {
    e.stopPropagation();
    const url = v.auditionAudioUrl || v.refAudioUrl;
    if (!url) return;
    if (playingVoiceId === v.id) {
      stopPreviewAudio();
      return;
    }
    stopPreviewAudio();
    const audio = new Audio(url);
    previewAudioRef.current = audio;
    setPlayingVoiceId(v.id);
    audio.onended = () => {
      if (previewAudioRef.current === audio) {
        previewAudioRef.current = null;
        setPlayingVoiceId(null);
      }
    };
    audio.onerror = () => {
      if (previewAudioRef.current === audio) {
        previewAudioRef.current = null;
        setPlayingVoiceId(null);
      }
    };
    void audio.play().catch(() => {
      setPlayingVoiceId(null);
    });
  };

  const handleApplySavedVoice = (v: SavedClonedVoice) => {
    setActiveVoiceId(v.id);
    onSelectRef(v.refAssetId, v.refText, v.breezeCloudVoiceId);
    if (isCloudEngine && v.breezeCloudVoiceId) {
      onSelectCloudVoice?.(
        v.breezeCloudVoiceId,
        v.name,
        v.auditionAudioUrl || v.refAudioUrl || null,
      );
    }
  };

  const handleSyncVoiceToCloud = async (v: SavedClonedVoice, e: React.MouseEvent) => {
    e.stopPropagation();
    if (syncingVoiceId) return;
    setSyncingVoiceId(v.id);
    setBankError(null);
    try {
      const res = await syncSavedVoiceToBreezeCloud(v.id, 'zh');
      await refreshSavedVoices();
      onSelectCloudVoice?.(
        res.breezeCloudVoiceId,
        v.name,
        v.auditionAudioUrl || v.refAudioUrl || null,
      );
      onCloudVoicesChanged?.();
    } catch (err) {
      setBankError(`同步「${v.name}」到 Breeze 云端失败：${formatApiError(err)}`);
    } finally {
      setSyncingVoiceId(null);
    }
  };

  const handleExportVoice = async (
    v: SavedClonedVoice,
    e: React.MouseEvent,
    format: 'zip' | 'wav' = 'zip',
  ) => {
    e.stopPropagation();
    if (exportingVoiceId) return;
    setExportingVoiceId(v.id);
    setBankError(null);
    try {
      await exportSavedVoice(v.id, v.name, format);
    } catch (err) {
      setBankError(`导出「${v.name}」失败：${formatApiError(err)}`);
    } finally {
      setExportingVoiceId(null);
    }
  };

  const handleImportVoicePack = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportingVoicePack(true);
    setBankError(null);
    try {
      const imported = await importSavedVoicePack(projectId, file);
      await refreshSavedVoices();
      await onAssetsChanged();
      setActiveVoiceId(imported.id);
      onSelectRef(imported.refAssetId, imported.refText, imported.breezeCloudVoiceId);
    } catch (err) {
      setBankError(`导入音色包失败：${formatApiError(err)}`);
    } finally {
      setImportingVoicePack(false);
    }
  };

  const handleRemoveSavedVoice = async (v: SavedClonedVoice, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      if (playingVoiceId === v.id) stopPreviewAudio();
      await deleteSavedVoice(v.id, Boolean(isCloudEngine && v.breezeCloudVoiceId));
      if (activeVoiceId === v.id || selectedRefAssetId === v.refAssetId) {
        setActiveVoiceId('');
        onClearRef?.();
      }
      await refreshSavedVoices();
      if (isCloudEngine && v.breezeCloudVoiceId) {
        onCloudVoicesChanged?.();
      }
    } catch {
      // ignore
    }
  };

  const openModal = () => {
    stopPreviewAudio();
    setModalNotice(null);
    setMicError(null);
    setStep(1);
    setModalOpen(true);
  };

  const closeModal = () => {
    if (recordingKey || auditionRunning || savingVoice) return;
    releaseMic();
    // If user closes modal mid-audition without saving, clean up any temporary cloud voices
    if (isCloudEngine && candidates.some((c) => c.cloudVoiceId)) {
      void cleanupPendingTempCloudVoices(null);
      setCandidates([]);
      setPickedCandidate(null);
    }
    setModalOpen(false);
  };

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !recordingKey && !auditionRunning && !savingVoice) {
        releaseMic();
        if (isCloudEngine && candidates.some((c) => c.cloudVoiceId)) {
          void cleanupPendingTempCloudVoices(null);
          setCandidates([]);
          setPickedCandidate(null);
        }
        setModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    modalOpen,
    recordingKey,
    auditionRunning,
    savingVoice,
    releaseMic,
    isCloudEngine,
    candidates,
    cleanupPendingTempCloudVoices,
  ]);

  const isDirection = variant === 'direction';

  return (
    <>
      <div
        className={`voice-bank-panel ${isDirection ? 'is-direction' : 'is-clone'}`}
        aria-label={isDirection ? '选择我的音色' : '我的音色库'}
      >
        <div className="voice-bank-head">
          <div className="voice-bank-title-group">
            <span className="voice-bank-title">
              {isDirection ? '选择我的音色' : '我的音色库'}
            </span>
            <span className="voice-bank-count">
              {savedVoices.length > 0 ? `${savedVoices.length} 个已保存` : '暂无音色'}
            </span>
          </div>

          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <label
              className="btn-glass btn-sm file-label"
              title="导入 .dhvoice.zip 便携音色包（跨设备/换机一键恢复）"
              style={{ margin: 0 }}
            >
              {importingVoicePack ? '导入中...' : '导入音色包'}
              <input
                type="file"
                accept=".zip,application/zip"
                disabled={importingVoicePack}
                onChange={(e) => void handleImportVoicePack(e)}
              />
            </label>
            {isDirection ? (
              <button
                type="button"
                className="btn-glass btn-sm voice-bank-action"
                onClick={openModal}
              >
                <IconPlus />
                录制新音色
              </button>
            ) : (
              <button
                type="button"
                className="btn-glow btn-sm voice-bank-action"
                onClick={openModal}
              >
                <IconMic />
                录制并克隆我的音色
              </button>
            )}
          </div>
        </div>

        <p className="voice-bank-subtitle">
          {isCloudEngine
            ? '云端克隆模式（方案 B）：录制多组语气后临时云端同文案盲听，选定保存后自动清理落选临时音色。已有本地音色也可一键同步至云端。'
            : isDirection
              ? '选定说话人声线后，配合下方导演指令即可精准控制情绪、语速与演绎风格。'
              : '点击音色卡片即可选用并试听，用于下方口播文案的零样本声音克隆合成。'}
        </p>

        {bankError ? (
          <div className="kaikou-scene-err" role="alert" style={{ marginBottom: 10 }}>
            {bankError}
          </div>
        ) : null}

        {savedVoices.length > 0 ? (
          <div className="voice-bank-grid" role="radiogroup" aria-label="已保存的克隆音色">
            {savedVoices.map((v) => {
              const isSelected = isCloudEngine
                ? Boolean(v.breezeCloudVoiceId && v.breezeCloudVoiceId === selectedCloudVoiceId)
                : activeVoiceId === v.id || selectedRefAssetId === v.refAssetId;
              const isPlaying = playingVoiceId === v.id;
              const canPreview = Boolean(v.auditionAudioUrl || v.refAudioUrl);
              return (
                <div
                  key={v.id}
                  role="radio"
                  aria-checked={isSelected}
                  tabIndex={0}
                  className={`voice-bank-card ${isSelected ? 'is-selected' : ''} ${isPlaying ? 'is-playing' : ''}`}
                  onClick={() => handleApplySavedVoice(v)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleApplySavedVoice(v);
                    }
                  }}
                >
                  <div className="voice-card-top">
                    <div className="voice-card-identity">
                      <span className="voice-card-name">{v.name}</span>
                      {v.sceneLabel ? (
                        <span className="voice-card-scene">{v.sceneLabel}</span>
                      ) : null}
                      {isCloudEngine ? (
                        <span
                          className={`step3-sync-tag ${v.breezeCloudVoiceId ? 'ok' : 'warn'}`}
                          style={{ fontSize: 10, padding: '1px 6px' }}
                        >
                          {v.breezeCloudVoiceId ? '云端就绪' : '仅本地'}
                        </span>
                      ) : null}
                    </div>
                    <div className="voice-card-controls">
                      {canPreview ? (
                        <button
                          type="button"
                          className={`voice-card-icon-btn ${isPlaying ? 'is-playing' : ''}`}
                          aria-label={isPlaying ? `暂停试听 ${v.name}` : `试听音色 ${v.name}`}
                          title={isPlaying ? '暂停试听' : '试听音色'}
                          onClick={(e) => handleTogglePreview(v, e)}
                        >
                          {isPlaying ? <IconPause /> : <IconPlay />}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="voice-card-icon-btn"
                        aria-label={`导出音色包 ${v.name}`}
                        title="导出便携音色包 (.dhvoice.zip，含全部情景参考音频与逐字稿)"
                        disabled={exportingVoiceId === v.id}
                        onClick={(e) => void handleExportVoice(v, e, 'zip')}
                      >
                        <IconDownloadVoice />
                      </button>
                      {!isDirection ? (
                        <button
                          type="button"
                          className="voice-card-icon-btn is-danger"
                          aria-label={`删除音色 ${v.name}`}
                          title="删除音色"
                          onClick={(e) => void handleRemoveSavedVoice(v, e)}
                        >
                          <IconTrash />
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <div className="voice-card-meta">
                    <span className="voice-card-excerpt" title={v.refText}>
                      {v.refText || '已配置参考音轨'}
                    </span>
                    {isCloudEngine && !v.breezeCloudVoiceId ? (
                      <button
                        type="button"
                        className="btn-glass btn-xs"
                        disabled={Boolean(syncingVoiceId)}
                        onClick={(e) => void handleSyncVoiceToCloud(v, e)}
                      >
                        {syncingVoiceId === v.id ? '同步中...' : '同步到云端'}
                      </button>
                    ) : isSelected ? (
                      <span className="voice-card-active-pill">
                        <IconCheck />
                        已选用
                      </span>
                    ) : (
                      <span className="voice-card-select-hint">点击选用</span>
                    )}
                  </div>
                  {!isCloudEngine && v.sceneRefs && v.sceneRefs.length > 1 ? (
                    <div
                      className="voice-card-scene-pills"
                      style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {v.sceneRefs.map((sr) => {
                        const srActive = selectedRefAssetId === sr.refAssetId;
                        return (
                          <button
                            key={sr.sceneKey + sr.refAssetId}
                            type="button"
                            className={`btn-xs ${srActive ? 'btn-glow' : 'btn-ghost'}`}
                            style={{ fontSize: 10.5, padding: '2px 7px' }}
                            title={`切换为「${sr.label}」情景参考音频`}
                            onClick={() => {
                              setActiveVoiceId(v.id);
                              onSelectRef(sr.refAssetId, sr.refText, sr.breezeCloudVoiceId ?? v.breezeCloudVoiceId);
                            }}
                          >
                            {sr.label}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="voice-bank-empty">
            <div className="voice-bank-empty-icon">
              <IconMic />
            </div>
            <div className="voice-bank-empty-copy">
              <strong>音色库还是空的</strong>
              <span>
                {isDirection
                  ? '先录制并克隆一个专属音色，即可在音色导演中自由切换情绪与语调。'
                  : '点击上方「录制并克隆我的音色」，按开口流程朗读几句话即可生成并保存专属音色。'}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Guided Voice Cloning Modal Dialog */}
      {modalOpen ? (
        <div
          className="kaikou-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="声音克隆引导弹窗"
          onClick={closeModal}
        >
          <div className="kaikou-modal" onClick={(e) => e.stopPropagation()}>
            <div className="kaikou-modal-head">
              <div>
                <strong>声音克隆向导（开口流程）</strong>
                <div className="muted" style={{ fontSize: 12 }}>
                  按指定语气录音 → 自动音质精修与克隆试听 → 命名保存为专属音色
                </div>
              </div>
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={Boolean(recordingKey) || auditionRunning || savingVoice}
                onClick={closeModal}
              >
                关闭
              </button>
            </div>

            {/* 3-Step Indicator */}
            <div className="kaikou-modal-steps" role="tablist">
              <button
                type="button"
                className={`kaikou-step-pill ${step === 1 ? 'active' : readyScenes.length > 0 ? 'done' : ''}`}
                onClick={() => !auditionRunning && setStep(1)}
              >
                <span>1</span> 语气引导录音 ({readyScenes.length}/3)
              </button>
              <button
                type="button"
                className={`kaikou-step-pill ${step === 2 ? 'active' : pickedCandidate ? 'done' : ''}`}
                disabled={readyScenes.length === 0 || Boolean(recordingKey)}
                onClick={() => candidates.length > 0 ? setStep(2) : void handleRunCloneAudition()}
              >
                <span>2</span> 克隆试听选定
              </button>
              <button
                type="button"
                className={`kaikou-step-pill ${step === 3 ? 'active' : ''}`}
                disabled={!pickedCandidate}
                onClick={() => setStep(3)}
              >
                <span>3</span> 保存我的音色
              </button>
            </div>

            <div className="kaikou-modal-body">
              {modalNotice ? (
                <div
                  className={`avatar-banner tone-${modalNotice.tone}`}
                  style={{ marginTop: 0 }}
                  role={modalNotice.tone === 'err' ? 'alert' : 'status'}
                >
                  <span>{modalNotice.text}</span>
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() => setModalNotice(null)}
                  >
                    关闭
                  </button>
                </div>
              ) : null}

              {/* STEP 1: Mic Permission + Guided Tone Recording */}
              {step === 1 ? (
                <div className="kaikou-step1">
                  {/* Mic Permission & Live Level Bar */}
                  <div className="kaikou-mic-bar">
                    <div className="kaikou-mic-status">
                      <span
                        className={`dot ${
                          micPermission === 'granted'
                            ? 'online'
                            : micPermission === 'denied'
                              ? 'offline'
                              : ''
                        }`}
                      />
                      <span>
                        {micPermission === 'granted'
                          ? '麦克风已授权就绪（已关闭降噪与自动增益以保留原声）'
                          : micPermission === 'denied'
                            ? '麦克风权限未开启'
                            : '录音前需获取浏览器麦克风权限'}
                      </span>
                    </div>
                    <div className="kaikou-mic-bar-right">
                      <label className="kaikou-wpe-toggle" title="如音频已按开口 Skill 精修至 -23 LUFS，勾选此项可跳过二次滤波">
                        <input
                          type="checkbox"
                          checked={skipDsp}
                          onChange={(e) => setSkipDsp(e.target.checked)}
                        />
                        <span>跳过二次精修</span>
                      </label>
                      <label className="kaikou-wpe-toggle">
                        <input
                          type="checkbox"
                          checked={useWpe}
                          disabled={skipDsp}
                          onChange={(e) => setUseWpe(e.target.checked)}
                        />
                        <span>去混响 (WPE)</span>
                      </label>
                      <label className="btn-glass btn-xs file-label" title="可一次多选 3 段情景音频（WAV/MP3）及可选逐字稿 .txt / summary.json">
                        {batchUploading ? '批量导入中...' : '批量导入 3 段音频'}
                        <input
                          type="file"
                          multiple
                          accept="audio/*,.txt,.json"
                          disabled={batchUploading || Boolean(recordingKey)}
                          onChange={(e) => void handleBatchUploadScenes(e)}
                        />
                      </label>
                      {micPermission !== 'granted' ? (
                        <button
                          type="button"
                          className="btn-glow btn-xs"
                          onClick={() => void ensureMicStream()}
                        >
                          <IconMic />
                          授权并开启麦克风
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {micPermission === 'granted' ? (
                    <div className="kaikou-mic-meter" aria-label="麦克风实时音量">
                      <div className="kaikou-mic-fill" style={{ width: `${micLevel}%` }} />
                    </div>
                  ) : null}

                  {micError ? <div className="kaikou-scene-err">{micError}</div> : null}

                  {/* Tone Selector Tabs */}
                  <div className="kaikou-tone-tabs">
                    {scenes.map((sc) => (
                      <button
                        key={sc.key}
                        type="button"
                        className={`kaikou-tone-tab ${activeSceneKey === sc.key ? 'active' : ''} ${sc.assetId ? 'recorded' : ''}`}
                        disabled={Boolean(recordingKey)}
                        onClick={() => setActiveSceneKey(sc.key)}
                      >
                        <span className="kaikou-tone-tab-head">
                          <strong>{sc.label}</strong>
                          {sc.assetId ? <IconCheck /> : null}
                        </span>
                        <span className="muted" style={{ fontSize: 11 }}>
                          {sc.report
                            ? `${sc.report.after.durationSec}s · SNR ${sc.report.after.snrDb}dB`
                            : '点击录制'}
                        </span>
                      </button>
                    ))}
                  </div>

                  {/* Teleprompter Card for Active Tone */}
                  <div className="kaikou-prompter">
                    <div className="kaikou-prompter-head">
                      <div>
                        <strong>指定语气：{currentScene.toneTitle}</strong>
                        <div className="muted" style={{ fontSize: 12 }}>
                          {currentScene.hint}
                        </div>
                      </div>
                      {currentScene.report ? (
                        <span
                          className={`step3-sync-tag ${currentScene.report.qualityPass ? 'ok' : 'warn'}`}
                        >
                          已精修 · {currentScene.report.after.durationSec}s · -23 LUFS
                        </span>
                      ) : null}
                    </div>

                    <textarea
                      className="glass-textarea kaikou-prompter-text"
                      rows={4}
                      value={currentScene.text}
                      onChange={(e) => updateScene(currentScene.key, { text: e.target.value })}
                      aria-label="当前语气朗读提词"
                    />

                    <div className="kaikou-prompter-actions">
                      <button
                        type="button"
                        className={
                          recordingKey === currentScene.key
                            ? 'btn-glow kaikou-rec-stop'
                            : 'btn-glow'
                        }
                        disabled={currentScene.busy}
                        onClick={() => void handleToggleRecord(currentScene)}
                      >
                        {recordingKey === currentScene.key ? <IconStop /> : <IconMic />}
                        {recordingKey === currentScene.key
                          ? `停止录音并精修 (${recordSec.toFixed(1)}s)`
                          : currentScene.assetId
                            ? `重新录制「${currentScene.label}」`
                            : `开始录制「${currentScene.label}」`}
                      </button>

                      <label className="btn-glass btn-sm file-label">
                        上传本地音频替代
                        <input
                          type="file"
                          accept="audio/*"
                          disabled={currentScene.busy || Boolean(recordingKey)}
                          onChange={(e) => void handleUploadLocalForScene(currentScene, e)}
                        />
                      </label>
                    </div>

                    {currentScene.busy ? (
                      <div className="muted" style={{ fontSize: 12 }}>
                        正在执行 kaikou 音质体检、高通滤波与响度精修...
                      </div>
                    ) : null}
                    {currentScene.error ? (
                      <div className="kaikou-scene-err">{currentScene.error}</div>
                    ) : null}
                    {currentScene.report?.warnings.length ? (
                      <div className="kaikou-scene-warn">{currentScene.report.warnings[0]}</div>
                    ) : null}
                    {currentScene.previewUrl ? (
                      <audio
                        key={currentScene.assetId}
                        controls
                        src={currentScene.previewUrl}
                        className="step3-mini-audio"
                      />
                    ) : null}
                  </div>
                </div>
              ) : null}

              {/* STEP 2: Clone Audition & Pick */}
              {step === 2 ? (
                <div className="kaikou-step2">
                  <div className="kaikou-audition-input-row">
                    <input
                      type="text"
                      className="glass-input"
                      value={auditionText}
                      onChange={(e) => setAuditionText(e.target.value)}
                      placeholder="试听文案（建议使用一段刚才没念过的话）..."
                      disabled={auditionRunning}
                    />
                    <button
                      type="button"
                      className="btn-glass btn-sm"
                      disabled={auditionRunning}
                      onClick={() => void handleRunCloneAudition()}
                    >
                      {auditionRunning ? '克隆生成中...' : '重新克隆试听'}
                    </button>
                  </div>

                  {auditionRunning ? (
                    <div className="avatar-empty-state">
                      {isCloudEngine
                        ? '正在调用 Breeze 云端 API 按方案 B 临时克隆并逐句生成同文案盲听样本（选定后将自动清理落选临时音色）...'
                        : '正在调用本机 Breeze TTS 2 GPU 按 kaikou 规范逐句克隆并统一响度（约需 15–40 秒）...'}
                    </div>
                  ) : candidates.length > 0 ? (
                    <div className="kaikou-blind-grid">
                      {candidates.map((cand) => (
                        <div
                          key={cand.auditionAssetId}
                          className={`kaikou-blind-card ${
                            pickedCandidate?.sceneKey === cand.sceneKey ? 'is-picked' : ''
                          }`}
                        >
                          <div className="kaikou-blind-head">
                            <strong>
                              {candidates.length > 1 ? cand.blindLabel : `克隆试听 · ${cand.sceneLabel}`}
                            </strong>
                            <span className="muted">{cand.durationSec}s</span>
                          </div>
                          <audio controls src={cand.audioUrl} className="step3-mini-audio" />
                          <div className="kaikou-blind-actions">
                            <button
                              type="button"
                              className="btn-glow btn-xs"
                              onClick={() => handleSelectCandidateForSave(cand)}
                            >
                              满意，选用此音色 →
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="avatar-empty-state">
                      点击上方「重新克隆试听」生成你的专属克隆音色预览。
                    </div>
                  )}
                </div>
              ) : null}

              {/* STEP 3: Name & Save Cloned Voice */}
              {step === 3 && pickedCandidate ? (
                <form className="kaikou-step3" onSubmit={handleSaveFinalVoice}>
                  <div className="kaikou-selected-summary">
                    <div>
                      <strong>已选定克隆音色（来源语气：{pickedCandidate.sceneLabel}）</strong>
                      <div className="muted" style={{ fontSize: 12 }}>
                        保存后将永久存入本地音色库，并自动填入步骤 2 声音克隆区，随时可一键复用。
                      </div>
                    </div>
                    <audio controls src={pickedCandidate.audioUrl} className="step3-mini-audio" />
                  </div>

                  <div className="avatar-meta-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
                    <label className="param-cell">
                      <span>音色名称 *</span>
                      <input
                        type="text"
                        className="glass-input"
                        placeholder="例如：我的日常声音 / Han 原声"
                        value={voiceName}
                        onChange={(e) => setVoiceName(e.target.value)}
                        disabled={savingVoice}
                      />
                    </label>

                    <label className="param-cell">
                      <span>同步绑定到数字人形象（可选）</span>
                      <select
                        className="glass-select"
                        value={bindProfileId}
                        onChange={(e) => setBindProfileId(e.target.value)}
                        disabled={savingVoice}
                      >
                        <option value="">仅保存到音色库，不绑定形象</option>
                        {avatarProfiles.map((p) => (
                          <option key={p.id} value={p.id}>
                            同步绑定至「{p.name}」
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <div className="kaikou-modal-footer">
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      disabled={savingVoice}
                      onClick={() => setStep(2)}
                    >
                      ← 返回重新试听
                    </button>
                    <button type="submit" className="btn-glow" disabled={savingVoice}>
                      {savingVoice ? '正在保存音色...' : '保存克隆音色并使用'}
                    </button>
                  </div>
                </form>
              ) : null}
            </div>

            {/* Footer for Step 1 */}
            {step === 1 ? (
              <div className="kaikou-modal-footer">
                <span className="muted" style={{ fontSize: 12 }}>
                  已录好 {readyScenes.length} / 3 种语气（至少录 1 种即可克隆，录满 3 种可盲听挑最佳）
                </span>
                <button
                  type="button"
                  className="btn-glow"
                  disabled={readyScenes.length === 0 || Boolean(recordingKey)}
                  onClick={() => void handleRunCloneAudition()}
                >
                  下一步：开始克隆试听 ({readyScenes.length} 组) →
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
};
