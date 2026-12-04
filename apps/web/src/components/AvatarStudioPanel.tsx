import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AvatarProfileRecord,
  AvatarProfileStatus,
  HeyGenAvatarModel,
  HeyGenResolution,
} from '@dh/shared';
import {
  type AssetWithPreview,
  type SavedClonedVoice,
  configureAvatarProfile,
  createAvatarProfile,
  deleteAvatarProfile,
  formatApiError,
  listAvatarProfiles,
  listSavedVoices,
  setDefaultAvatarProfile,
  updateAvatarProfile,
  uploadAssetFile,
} from '../api.js';

export interface AvatarStudioPanelProps {
  projectId: string;
  heygenLoggedIn: boolean;
  audioAssets?: AssetWithPreview[];
  preselectedImageAsset?: AssetWithPreview | null;
  onClearPreselected?: () => void;
  onAssetsChanged: () => Promise<void> | void;
  onProfilesChanged?: (profiles: AvatarProfileRecord[]) => void;
  onProfileActivated?: (profile: AvatarProfileRecord) => void;
  onUseVoiceForClone?: (voiceAssetId: string, voiceRefText: string) => void;
  onOpenHeyGenDrawer: () => void;
}

const STATUS_BADGE: Record<
  AvatarProfileStatus,
  { label: string; tone: 'ok' | 'info' | 'warn' | 'err' }
> = {
  heygen_synced: { label: 'HeyGen 已同步', tone: 'ok' },
  local_ready: { label: '本地已存档', tone: 'info' },
  draft: { label: '待配置', tone: 'warn' },
  sync_error: { label: '需检查', tone: 'err' },
};

function isIntermediateVoiceAsset(asset: AssetWithPreview): boolean {
  const n = asset.name.toLowerCase();
  return (
    /^voice_(chat|explain|en_num)_\d+\.webm$/.test(n) ||
    n.startsWith('kaikou盲听_') ||
    n.startsWith('kaikou精修_') ||
    n.includes('_人声分离_')
  );
}

const IconUserCard: React.FC = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <circle cx="9.5" cy="10.5" r="2.3" />
    <path d="M6 16.5c.8-1.9 2.2-2.7 3.5-2.7s2.7.8 3.5 2.7" />
    <path d="M15.5 9.5h3M15.5 13h2.2" />
  </svg>
);

const IconPlus: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
    <path d="M12 5v14M5 12h14" />
  </svg>
);

const IconRefresh: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
    <path d="M3 3v5h5" />
  </svg>
);

const IconCheck: React.FC = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

const IconInfo: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 16v-4M12 8h.01" />
  </svg>
);

export const AvatarStudioPanel: React.FC<AvatarStudioPanelProps> = ({
  projectId,
  heygenLoggedIn,
  audioAssets = [],
  preselectedImageAsset,
  onClearPreselected,
  onAssetsChanged,
  onProfilesChanged,
  onProfileActivated,
  onUseVoiceForClone,
  onOpenHeyGenDrawer,
}) => {
  const [profiles, setProfiles] = useState<AvatarProfileRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [showSpecGuide, setShowSpecGuide] = useState(false);
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitStage, setSubmitStage] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: 'ok' | 'err' | 'info'; text: string } | null>(null);

  // Edit existing profile state
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editModel, setEditModel] = useState<HeyGenAvatarModel>('heygen-avatar-6-turbo');
  const [editRes, setEditRes] = useState<HeyGenResolution>('1080p');
  const [editMotion, setEditMotion] = useState('');
  const [editVoiceAssetId, setEditVoiceAssetId] = useState<string>('');
  const [editVoiceRefText, setEditVoiceRefText] = useState('');
  const [editVoiceFile, setEditVoiceFile] = useState<File | null>(null);
  const [editVoiceFileUrl, setEditVoiceFileUrl] = useState<string | null>(null);
  const [editLookIds, setEditLookIds] = useState<string[]>([]);
  const [editLookUrlMap, setEditLookUrlMap] = useState<Record<string, string>>({});
  const [editNewLookFiles, setEditNewLookFiles] = useState<File[]>([]);
  const [editNewLookUrls, setEditNewLookUrls] = useState<string[]>([]);
  const [editSaving, setEditSaving] = useState(false);
  const [editStage, setEditStage] = useState<string | null>(null);

  // Form fields
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [defaultModel, setDefaultModel] = useState<HeyGenAvatarModel>('heygen-avatar-6-turbo');
  const [defaultResolution, setDefaultResolution] = useState<HeyGenResolution>('1080p');
  const [motionPrompt, setMotionPrompt] = useState(
    '自然微笑、眼神专注镜头、适度点头与轻柔手势表达',
  );
  const [autoConfigure, setAutoConfigure] = useState(true);
  const [primaryFile, setPrimaryFile] = useState<File | null>(null);
  const [primaryPreview, setPrimaryPreview] = useState<string | null>(null);
  const [lookFiles, setLookFiles] = useState<File[]>([]);
  const [lookPreviews, setLookPreviews] = useState<string[]>([]);
  const [voiceFile, setVoiceFile] = useState<File | null>(null);
  const [extraVoiceFiles, setExtraVoiceFiles] = useState<File[]>([]);
  const [voicePreview, setVoicePreview] = useState<string | null>(null);
  const [createVoiceAssetId, setCreateVoiceAssetId] = useState('');
  const [voiceRefText, setVoiceRefText] = useState('');
  const [savedVoices, setSavedVoices] = useState<SavedClonedVoice[]>([]);

  const formRef = useRef<HTMLDivElement | null>(null);

  const refreshSavedVoices = useCallback(async () => {
    try {
      const res = await listSavedVoices(projectId);
      setSavedVoices(res.voices || []);
    } catch {
      // non-fatal if voice bank endpoint is temporarily unavailable
    }
  }, [projectId]);

  const refreshProfiles = useCallback(async () => {
    try {
      const res = await listAvatarProfiles(projectId);
      setProfiles(res.profiles);
      onProfilesChanged?.(res.profiles);
      if (res.profiles.length === 0) {
        setShowCreateForm(true);
      }
    } catch (err) {
      setBanner({ tone: 'err', text: `加载形象档案失败：${formatApiError(err)}` });
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void refreshProfiles();
  }, [refreshProfiles]);

  useEffect(() => {
    void refreshSavedVoices();
  }, [refreshSavedVoices, audioAssets.length, showCreateForm, editingId]);

  // If user clicked "用此图创建形象" from Step 1 asset preview
  useEffect(() => {
    if (!preselectedImageAsset) return;
    setShowCreateForm(true);
    setPrimaryFile(null);
    setPrimaryPreview(preselectedImageAsset.previewUrl);
    if (!name.trim()) {
      const cleanName = preselectedImageAsset.name.replace(/\.[^.]+$/, '');
      setName(cleanName.slice(0, 24) || '新数字人形象');
    }
    setBanner({
      tone: 'info',
      text: `已选定素材「${preselectedImageAsset.name}」作为主形象照，补充名称后点击「上传存档并由 Agent 自动配置」即可。`,
    });
    setTimeout(() => {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 60);
  }, [preselectedImageAsset]);

  // Cleanup local object URLs independently so changing one preview does not revoke others (F-06)
  useEffect(() => {
    return () => {
      if (primaryPreview?.startsWith('blob:')) URL.revokeObjectURL(primaryPreview);
    };
  }, [primaryPreview]);

  useEffect(() => {
    return () => {
      lookPreviews.forEach((u) => {
        if (u.startsWith('blob:')) URL.revokeObjectURL(u);
      });
    };
  }, [lookPreviews]);

  useEffect(() => {
    return () => {
      if (voicePreview?.startsWith('blob:')) URL.revokeObjectURL(voicePreview);
    };
  }, [voicePreview]);

  const handlePrimaryFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    onClearPreselected?.();
    setPrimaryFile(file);
    setPrimaryPreview(URL.createObjectURL(file));
    if (!name.trim()) {
      setName(file.name.replace(/\.[^.]+$/, '').slice(0, 24));
    }
    e.target.value = '';
  };

  const handleLookFilesChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const allFiles = Array.from(e.target.files ?? []);
    const files = allFiles.slice(0, 6);
    if (files.length === 0) return;
    if (allFiles.length > 6) {
      setBanner({
        tone: 'info',
        text: `最多支持上传 6 张辅助造型图，已自动选取前 6 张（共选择 ${allFiles.length} 张）。`,
      });
    }
    setLookFiles(files);
    setLookPreviews(files.map((f) => URL.createObjectURL(f)));
    e.target.value = '';
  };

  const handleVoiceFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const allFiles = Array.from(e.target.files ?? []);
    if (allFiles.length === 0) return;
    const chosen = allFiles.slice(0, 3);
    setCreateVoiceAssetId('');
    // Prefer 'chat' / S2 as primary avatar voice when user selects 3 Kaikou scene files
    const primaryIdx = Math.max(
      0,
      chosen.findIndex((f) => /chat|s2|日常|聊天/i.test(f.name)),
    );
    const primary = chosen[primaryIdx];
    const extras = chosen.filter((_, idx) => idx !== primaryIdx);
    setVoiceFile(primary);
    setExtraVoiceFiles(extras);
    setVoicePreview(URL.createObjectURL(primary));
    if (allFiles.length > 3) {
      setBanner({
        tone: 'info',
        text: `最多支持一次选择 3 段情景参考音频，已自动选取前 3 段（共选择 ${allFiles.length} 段）。`,
      });
    } else if (chosen.length > 1) {
      setBanner({
        tone: 'info',
        text: `已选 ${chosen.length} 段情景参考音频：主参考「${primary.name}」将绑定至形象，全部 ${chosen.length} 段均会上传至素材库供声音克隆盲听使用。`,
      });
    }
    e.target.value = '';
  };

  const handleSelectCreateSavedVoice = (voiceId: string) => {
    if (voicePreview?.startsWith('blob:')) URL.revokeObjectURL(voicePreview);
    setVoiceFile(null);
    if (!voiceId) {
      setCreateVoiceAssetId('');
      setVoicePreview(null);
      setVoiceRefText('');
      return;
    }
    const matched = savedVoices.find((v) => v.id === voiceId);
    if (!matched) return;
    setCreateVoiceAssetId(matched.refAssetId);
    setVoicePreview(
      matched.refAudioUrl ||
        matched.auditionAudioUrl ||
        audioAssets.find((a) => a.id === matched.refAssetId)?.previewUrl ||
        null,
    );
    if (matched.refText) {
      setVoiceRefText(matched.refText);
    }
  };

  const handleApplySavedVoiceToEdit = (voice: SavedClonedVoice) => {
    if (editVoiceFileUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(editVoiceFileUrl);
    }
    setEditVoiceFile(null);
    setEditVoiceFileUrl(null);
    setEditVoiceAssetId(voice.refAssetId);
    if (voice.refText) {
      setEditVoiceRefText(voice.refText);
    }
  };

  const resetForm = () => {
    setName('');
    setDescription('');
    setPrimaryFile(null);
    setPrimaryPreview(null);
    setLookFiles([]);
    setLookPreviews([]);
    setVoiceFile(null);
    setExtraVoiceFiles([]);
    setVoicePreview(null);
    setCreateVoiceAssetId('');
    setVoiceRefText('');
    onClearPreselected?.();
  };

  const handleCreateAndConfigure = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setBanner({ tone: 'err', text: '请先填写形象名称（例如：Han 主播）。' });
      return;
    }
    if (!primaryFile && !preselectedImageAsset) {
      setBanner({ tone: 'err', text: '请先上传主形象照（JPG / PNG / WebP 人像图）。' });
      return;
    }

    setSubmitting(true);
    setBanner(null);
    try {
      let primaryAssetId = preselectedImageAsset?.id ?? '';
      if (primaryFile) {
        setSubmitStage('正在上传主形象照到本地素材库...');
        const uploaded = await uploadAssetFile(projectId, 'portrait', primaryFile);
        primaryAssetId = uploaded.id;
      }

      const lookAssetIds: string[] = [];
      for (let i = 0; i < lookFiles.length; i += 1) {
        setSubmitStage(`正在上传辅助造型图 (${i + 1}/${lookFiles.length})...`);
        const up = await uploadAssetFile(projectId, 'image', lookFiles[i]);
        lookAssetIds.push(up.id);
      }

      let voiceAssetId: string | null = createVoiceAssetId || null;
      if (voiceFile) {
        setSubmitStage('正在上传主参考人声音频...');
        const up = await uploadAssetFile(projectId, 'audio', voiceFile);
        voiceAssetId = up.id;
      }
      for (let i = 0; i < extraVoiceFiles.length; i += 1) {
        setSubmitStage(`正在上传额外情景参考音频 (${i + 1}/${extraVoiceFiles.length})...`);
        await uploadAssetFile(projectId, 'audio', extraVoiceFiles[i]);
      }

      setSubmitStage(
        autoConfigure
          ? 'Agent 正在自动归档、规格体检并同步 HeyGen...'
          : '正在保存本地形象档案...',
      );

      const res = await createAvatarProfile({
        projectId,
        name: trimmedName,
        description: description.trim() || undefined,
        primaryImageAssetId: primaryAssetId,
        lookAssetIds,
        voiceAssetId,
        voiceRefText: voiceRefText.trim() || undefined,
        defaultModel,
        defaultResolution,
        motionPrompt: motionPrompt.trim() || undefined,
        autoConfigure,
        setAsDefault: true,
      });

      await refreshProfiles();
      await onAssetsChanged();
      onProfileActivated?.(res.profile);
      setInspectedId(res.profile.id);
      setShowCreateForm(false);
      resetForm();
      setBanner({ tone: 'ok', text: res.message });
    } catch (err) {
      setBanner({ tone: 'err', text: `创建形象失败：${formatApiError(err)}` });
    } finally {
      setSubmitting(false);
      setSubmitStage(null);
    }
  };

  const handleReconfigure = async (profile: AvatarProfileRecord) => {
    setBusyId(profile.id);
    setBanner(null);
    try {
      const res = await configureAvatarProfile(profile.id, { setAsDefault: true });
      await refreshProfiles();
      onProfileActivated?.(res.profile);
      setInspectedId(res.profile.id);
      setBanner({ tone: res.heygenSynced ? 'ok' : 'info', text: res.message });
    } catch (err) {
      setBanner({ tone: 'err', text: `Agent 配置失败：${formatApiError(err)}` });
    } finally {
      setBusyId(null);
    }
  };

  const handleSetDefault = async (profile: AvatarProfileRecord) => {
    setBusyId(profile.id);
    try {
      const res = await setDefaultAvatarProfile(profile.id);
      await refreshProfiles();
      onProfileActivated?.(res.profile);
      setBanner({ tone: 'ok', text: `已将「${res.profile.name}」设为当前项目默认形象。` });
    } catch (err) {
      setBanner({ tone: 'err', text: formatApiError(err) });
    } finally {
      setBusyId(null);
    }
  };

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const handleDelete = async (profile: AvatarProfileRecord) => {
    if (confirmDeleteId !== profile.id) {
      setConfirmDeleteId(profile.id);
      return;
    }
    setConfirmDeleteId(null);
    setBusyId(profile.id);
    try {
      await deleteAvatarProfile(profile.id);
      if (inspectedId === profile.id) setInspectedId(null);
      if (editingId === profile.id) setEditingId(null);
      await refreshProfiles();
      setBanner({ tone: 'info', text: `已删除形象档案「${profile.name}」及其本地存档。` });
    } catch (err) {
      setBanner({ tone: 'err', text: formatApiError(err) });
    } finally {
      setBusyId(null);
    }
  };

  const openEditProfile = (profile: AvatarProfileRecord) => {
    if (editingId === profile.id) {
      setEditingId(null);
      return;
    }
    setInspectedId(null);
    setShowCreateForm(false);
    setEditingId(profile.id);
    setEditName(profile.name);
    setEditDesc(profile.description || '');
    setEditModel(profile.defaultModel);
    setEditRes(profile.defaultResolution);
    setEditMotion(profile.motionPrompt || '');
    setEditVoiceAssetId(profile.voiceAssetId || '');
    setEditVoiceRefText(profile.voiceRefText || '');
    if (editVoiceFileUrl?.startsWith('blob:')) URL.revokeObjectURL(editVoiceFileUrl);
    setEditVoiceFile(null);
    setEditVoiceFileUrl(null);
    setEditLookIds([...profile.lookAssetIds]);
    const urlMap: Record<string, string> = {};
    profile.lookAssetIds.forEach((id, idx) => {
      if (profile.lookImageUrls[idx]) urlMap[id] = profile.lookImageUrls[idx];
    });
    setEditLookUrlMap(urlMap);
    editNewLookUrls.forEach((u) => {
      if (u.startsWith('blob:')) URL.revokeObjectURL(u);
    });
    setEditNewLookFiles([]);
    setEditNewLookUrls([]);
  };

  const handleEditVoiceUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (editVoiceFileUrl?.startsWith('blob:')) URL.revokeObjectURL(editVoiceFileUrl);
    setEditVoiceAssetId('');
    setEditVoiceFile(file);
    setEditVoiceFileUrl(URL.createObjectURL(file));
    setEditVoiceRefText('');
    e.target.value = '';
  };

  const handleEditAddLooks = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    const room = Math.max(0, 6 - editLookIds.length - editNewLookFiles.length);
    const chosen = files.slice(0, room);
    if (chosen.length === 0) {
      setBanner({ tone: 'info', text: '单个形象最多保留 6 张辅助形象图。' });
      e.target.value = '';
      return;
    }
    setEditNewLookFiles((prev) => [...prev, ...chosen]);
    setEditNewLookUrls((prev) => [...prev, ...chosen.map((f) => URL.createObjectURL(f))]);
    e.target.value = '';
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingId) return;
    if (!editName.trim()) {
      setBanner({ tone: 'err', text: '形象名称不能为空。' });
      return;
    }
    setEditSaving(true);
    setBanner(null);
    try {
      let finalVoiceAssetId: string | null = editVoiceAssetId || null;
      if (editVoiceFile) {
        setEditStage('正在上传参考语音...');
        const up = await uploadAssetFile(projectId, 'audio', editVoiceFile);
        finalVoiceAssetId = up.id;
      }

      const addedLookIds: string[] = [];
      for (let i = 0; i < editNewLookFiles.length; i += 1) {
        setEditStage(`正在上传辅助形象图 (${i + 1}/${editNewLookFiles.length})...`);
        const up = await uploadAssetFile(projectId, 'image', editNewLookFiles[i]);
        addedLookIds.push(up.id);
      }

      const finalLookIds = Array.from(new Set([...editLookIds, ...addedLookIds]));

      setEditStage('正在保存设置并同步到本地存档...');
      const res = await updateAvatarProfile(editingId, {
        name: editName.trim(),
        description: editDesc.trim(),
        defaultModel: editModel,
        defaultResolution: editRes,
        motionPrompt: editMotion.trim(),
        voiceAssetId: finalVoiceAssetId,
        voiceRefText: editVoiceRefText.trim(),
        lookAssetIds: finalLookIds,
      });

      await refreshProfiles();
      await onAssetsChanged();
      if (res.profile.isDefault) {
        onProfileActivated?.(res.profile);
      }
      setEditingId(null);
      setInspectedId(res.profile.id);
      setBanner({ tone: 'ok', text: res.message });
    } catch (err) {
      setBanner({ tone: 'err', text: `保存形象设置失败：${formatApiError(err)}` });
    } finally {
      setEditSaving(false);
      setEditStage(null);
    }
  };

  const inspectedProfile = profiles.find((p) => p.id === inspectedId) ?? null;
  const editingProfile = profiles.find((p) => p.id === editingId) ?? null;

  return (
    <section className="glass-card avatar-studio-card" aria-label="数字人形象档案室">
      <div className="card-head">
        <h2>
          <span className="step-num avatar-step-icon">
            <IconUserCard />
          </span>
          数字人形象档案室（本地存档 · Agent 自动配置）
        </h2>
        <div className="card-head-meta">
          <span className="muted">本地已存档 {profiles.length} 个形象</span>
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => setShowSpecGuide((v) => !v)}
          >
            <IconInfo />
            {showSpecGuide ? '收起创建规范' : 'HeyGen 形象规范'}
          </button>
          <button
            type="button"
            className={showCreateForm ? 'btn-glass btn-sm' : 'btn-glow btn-sm'}
            onClick={() => setShowCreateForm((v) => !v)}
          >
            <IconPlus />
            {showCreateForm ? '收起上传面板' : '上传资料新建形象'}
          </button>
        </div>
      </div>

      {showSpecGuide ? (
        <div className="avatar-spec-guide">
          <div className="avatar-spec-col">
            <strong>HeyGen API v3 支持的两种形象模式</strong>
            <ul>
              <li>
                <strong>Avatar 6 单图直驱（推荐，免训练）</strong>：只需 1 张高清正面半身人像照，工作台在生成口播时自动上传驱动，支持 1080p / 2K 与动作提示词控制。
              </li>
              <li>
                <strong>Photo Avatar 持久化档案（自动同步）</strong>：配置好 HeyGen API Key 后，Agent 会将主形象照自动上传至 HeyGen 资产库并尝试注册为可复用 Photo Avatar，同时在本地磁盘永久归档。
              </li>
            </ul>
          </div>
          <div className="avatar-spec-col">
            <strong>需准备的上传资料清单</strong>
            <ul>
              <li>
                <strong>主形象照（必填）</strong>：JPG / PNG / WebP，推荐 9:16 竖屏（≥ 720×1280），光线均匀、正面免冠、无墨镜或遮挡。
              </li>
              <li>
                <strong>辅助造型图（可选，最多 6 张）</strong>：不同服装/光线的半身人像，归档留存供多造型切换。
              </li>
              <li>
                <strong>参考人声音频（可选）</strong>：5–30 秒无背景音干声（WAV / MP3），自动随形象归档，供第 2 步声音克隆使用。
              </li>
            </ul>
          </div>
        </div>
      ) : null}

      {banner ? (
        <div
          className={`avatar-banner tone-${banner.tone}`}
          role={banner.tone === 'err' ? 'alert' : 'status'}
        >
          <span>{banner.text}</span>
          {!heygenLoggedIn && banner.tone !== 'err' ? (
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={onOpenHeyGenDrawer}
            >
              配置 HeyGen Key
            </button>
          ) : null}
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => setBanner(null)}
          >
            关闭
          </button>
        </div>
      ) : null}

      {/* Upload & Agent Auto-Configure Form */}
      {showCreateForm ? (
        <form
          ref={formRef as unknown as React.RefObject<HTMLFormElement>}
          className="avatar-create-form"
          onSubmit={handleCreateAndConfigure}
        >
          <div className="avatar-upload-slots">
            {/* Slot 1: Primary Portrait (Required) */}
            <label className={`avatar-drop-slot ${primaryPreview ? 'has-media' : ''}`}>
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handlePrimaryFileChange}
                disabled={submitting}
              />
              {primaryPreview ? (
                <img
                  src={primaryPreview}
                  alt="主形象照预览"
                  className="avatar-slot-thumb"
                />
              ) : (
                <div className="avatar-slot-placeholder">
                  <strong>主形象照（必填）</strong>
                  <span>点击选择 9:16 正面清晰人像</span>
                  <span className="muted">JPG / PNG / WebP · ≤10MB</span>
                </div>
              )}
              <span className="avatar-slot-caption">
                {primaryFile
                  ? primaryFile.name
                  : preselectedImageAsset
                    ? `素材库：${preselectedImageAsset.name}`
                    : '点击上传主形象照'}
              </span>
            </label>

            {/* Slot 2: Extra Look Photos (Optional) */}
            <label className={`avatar-drop-slot ${lookPreviews.length > 0 ? 'has-media' : ''}`}>
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                onChange={handleLookFilesChange}
                disabled={submitting}
              />
              {lookPreviews.length > 0 ? (
                <div className="avatar-look-strip">
                  {lookPreviews.map((url, idx) => (
                    <img key={url} src={url} alt={`造型图 ${idx + 1}`} />
                  ))}
                </div>
              ) : (
                <div className="avatar-slot-placeholder">
                  <strong>辅助造型图（可选）</strong>
                  <span>最多 6 张不同服装/光线人像</span>
                  <span className="muted">归档至本地形象目录</span>
                </div>
              )}
              <span className="avatar-slot-caption">
                {lookFiles.length > 0
                  ? `已选 ${lookFiles.length} 张造型参考图`
                  : '点击上传造型参考图（可选）'}
              </span>
            </label>

            {/* Slot 3: Reference Voice (Optional) */}
            <div className={`avatar-drop-slot audio-slot ${voicePreview || createVoiceAssetId ? 'has-media' : ''}`}>
              <label className="avatar-audio-picker">
                <input
                  type="file"
                  accept="audio/wav,audio/mpeg,audio/mp3,audio/x-m4a,audio/*"
                  multiple
                  onChange={handleVoiceFileChange}
                  disabled={submitting}
                />
                <div className="avatar-slot-placeholder">
                  <strong>参考人声音频（可选 · 支持多选 3 段）</strong>
                  <span>5–30 秒清晰干声，可一次选 3 段情景音频或直接选下方音色</span>
                  <span className="muted">
                    {voiceFile
                      ? extraVoiceFiles.length > 0
                        ? `已选 ${1 + extraVoiceFiles.length} 段（主：${voiceFile.name}）`
                        : voiceFile.name
                      : createVoiceAssetId
                        ? `已选音色：${savedVoices.find((v) => v.refAssetId === createVoiceAssetId)?.name ?? '已保存音色'}`
                        : 'WAV / MP3 / M4A（支持多选）'}
                  </span>
                </div>
              </label>
              {savedVoices.length > 0 ? (
                <select
                  className="glass-select select-sm"
                  style={{ width: '100%', marginTop: 6 }}
                  aria-label="直接选择已做好的克隆音色"
                  value={
                    voiceFile
                      ? ''
                      : (savedVoices.find((v) => v.refAssetId === createVoiceAssetId)?.id ?? '')
                  }
                  onChange={(e) => handleSelectCreateSavedVoice(e.target.value)}
                  disabled={submitting}
                >
                  <option value="">或直接选择已做好的音色 ({savedVoices.length})...</option>
                  {savedVoices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                      {v.sceneLabel ? ` · ${v.sceneLabel}` : ''}
                    </option>
                  ))}
                </select>
              ) : null}
              {voicePreview ? (
                <>
                  <audio controls src={voicePreview} className="avatar-inline-audio" />
                  <input
                    type="text"
                    className="glass-input"
                    style={{ marginTop: 6, width: '100%', fontSize: 12 }}
                    placeholder="参考人声对应台词（选填，用于 Breeze 声音克隆）"
                    value={voiceRefText}
                    onChange={(e) => setVoiceRefText(e.target.value)}
                    disabled={submitting}
                  />
                </>
              ) : null}
            </div>
          </div>

          <div className="avatar-meta-grid">
            <label className="param-cell">
              <span>形象名称 *</span>
              <input
                type="text"
                className="glass-input"
                placeholder="例如：Han 科技主播"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={submitting}
              />
            </label>

            <label className="param-cell">
              <span>默认 HeyGen 模型</span>
              <select
                className="glass-select"
                value={defaultModel}
                onChange={(e) => setDefaultModel(e.target.value as HeyGenAvatarModel)}
                disabled={submitting}
              >
                <option value="heygen-avatar-6-turbo">Avatar 6 Turbo（快速 / 10 积分/秒）</option>
                <option value="heygen-avatar-6">Avatar 6 Standard（旗舰画质 / 20 积分/秒）</option>
              </select>
            </label>

            <label className="param-cell">
              <span>默认分辨率</span>
              <select
                className="glass-select"
                value={defaultResolution}
                onChange={(e) => setDefaultResolution(e.target.value as HeyGenResolution)}
                disabled={submitting}
              >
                <option value="1080p">1080p (1080×1920)</option>
                <option value="2k">2K 超清</option>
              </select>
            </label>

            <label className="param-cell avatar-span-2">
              <span>动作与表情风格提示词（Motion Prompt）</span>
              <input
                type="text"
                className="glass-input"
                placeholder="例如：自然微笑、眼神专注镜头、适度点头与手势"
                value={motionPrompt}
                onChange={(e) => setMotionPrompt(e.target.value)}
                disabled={submitting}
              />
            </label>

            <label className="param-cell">
              <span>形象备注（可选）</span>
              <input
                type="text"
                className="glass-input"
                placeholder="如：日常黑色卫衣造型"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                disabled={submitting}
              />
            </label>
          </div>

          <div className="avatar-form-footer">
            <label className="avatar-checkbox">
              <input
                type="checkbox"
                checked={autoConfigure}
                onChange={(e) => setAutoConfigure(e.target.checked)}
                disabled={submitting}
              />
              <span>
                上传后自动由 Agent 配置（本地归档 + 规格体检 + HeyGen v3 同步 + 设为默认形象）
              </span>
            </label>

            <div className="avatar-form-actions">
              {profiles.length > 0 ? (
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    resetForm();
                    setShowCreateForm(false);
                  }}
                  disabled={submitting}
                >
                  取消
                </button>
              ) : null}
              <button
                type="submit"
                className="btn-glow"
                disabled={submitting}
              >
                {submitting
                  ? submitStage || 'Agent 配置中...'
                  : autoConfigure
                    ? '上传存档并由 Agent 自动配置'
                    : '仅保存本地形象档案'}
              </button>
            </div>
          </div>
        </form>
      ) : null}

      {/* Archived Avatars Gallery */}
      {loading ? (
        <div className="avatar-empty-state muted">正在读取本地形象档案...</div>
      ) : profiles.length === 0 ? (
        <div className="avatar-empty-state">
          <span>暂无本地数字人形象档案。上传 1 张正面清晰人像即可由 Agent 自动归档并配置。</span>
        </div>
      ) : (
        <div className="avatar-gallery">
          {profiles.map((p) => {
            const badge = STATUS_BADGE[p.status] ?? STATUS_BADGE.draft;
            const isInspected = inspectedId === p.id;
            const isBusy = busyId === p.id;
            return (
              <div
                key={p.id}
                className={`avatar-profile-card ${p.isDefault ? 'is-default' : ''} ${isInspected ? 'is-selected' : ''}`}
              >
                <button
                  type="button"
                  className="avatar-card-media"
                  onClick={() => setInspectedId(isInspected ? null : p.id)}
                  title="点击查看本地存档与 Agent 配置日志"
                >
                  {p.primaryImageUrl ? (
                    <img src={p.primaryImageUrl} alt={p.name} />
                  ) : (
                    <div className="avatar-card-fallback">无预览图</div>
                  )}
                  {p.isDefault ? (
                    <span className="avatar-default-pill">当前默认</span>
                  ) : null}
                  <span className={`avatar-status-pill tone-${badge.tone}`}>
                    {badge.label}
                  </span>
                </button>

                <div className="avatar-card-body">
                  <div className="avatar-card-title" title={p.name}>
                    {p.name}
                  </div>
                  <div className="avatar-card-meta">
                    <span>{p.defaultModel === 'heygen-avatar-6' ? 'Avatar 6' : 'Avatar 6 Turbo'}</span>
                    <span>·</span>
                    <span>{p.defaultResolution.toUpperCase()}</span>
                    {p.lookAssetIds.length > 0 ? (
                      <>
                        <span>·</span>
                        <span>+{p.lookAssetIds.length} 造型</span>
                      </>
                    ) : null}
                    {p.voiceAssetId ? (
                      <>
                        <span>·</span>
                        <span>
                          {(() => {
                            const matchedVoice = savedVoices.find(
                              (v) => v.refAssetId === p.voiceAssetId,
                            );
                            return matchedVoice ? `音色:${matchedVoice.name}` : '含人声';
                          })()}
                        </span>
                      </>
                    ) : null}
                  </div>

                  <div className="avatar-card-actions">
                    {!p.isDefault ? (
                      <button
                        type="button"
                        className="btn-glass btn-xs"
                        disabled={isBusy}
                        onClick={() => handleSetDefault(p)}
                      >
                        <IconCheck />
                        设为默认
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn-glass btn-xs"
                      disabled={isBusy}
                      onClick={() => handleReconfigure(p)}
                    >
                      <IconRefresh />
                      {isBusy ? '配置中...' : 'Agent 配置'}
                    </button>
                    <button
                      type="button"
                      className={editingId === p.id ? 'btn-glow btn-xs' : 'btn-glass btn-xs'}
                      disabled={isBusy}
                      onClick={() => openEditProfile(p)}
                    >
                      {editingId === p.id ? '收起编辑' : '编辑设置'}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() => {
                        setEditingId(null);
                        setInspectedId(isInspected ? null : p.id);
                      }}
                    >
                      {isInspected ? '收起' : '详情'}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Inline Profile Editor (Reference Voice for Breeze Clone + Auxiliary Looks) */}
      {editingProfile ? (
        <form
          className="avatar-edit-panel"
          onSubmit={handleSaveEdit}
          aria-label={`编辑形象 ${editingProfile.name}`}
        >
          <div className="avatar-inspector-head">
            <div>
              <strong>编辑形象设置 · {editingProfile.name}</strong>
              <span className="muted"> · 绑定参考语音供 Breeze 克隆音色，或添加辅助造型图</span>
            </div>
            <button
              type="button"
              className="btn-ghost btn-xs"
              onClick={() => setEditingId(null)}
            >
              取消
            </button>
          </div>

          <div className="avatar-meta-grid">
            <label className="param-cell">
              <span>形象名称 *</span>
              <input
                type="text"
                className="glass-input"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                disabled={editSaving}
              />
            </label>

            <label className="param-cell">
              <span>默认 HeyGen 模型</span>
              <select
                className="glass-select"
                value={editModel}
                onChange={(e) => setEditModel(e.target.value as HeyGenAvatarModel)}
                disabled={editSaving}
              >
                <option value="heygen-avatar-6-turbo">Avatar 6 Turbo</option>
                <option value="heygen-avatar-6">Avatar 6 Standard</option>
              </select>
            </label>

            <label className="param-cell">
              <span>默认分辨率</span>
              <select
                className="glass-select"
                value={editRes}
                onChange={(e) => setEditRes(e.target.value as HeyGenResolution)}
                disabled={editSaving}
              >
                <option value="1080p">1080p (1080×1920)</option>
                <option value="2k">2K 超清</option>
              </select>
            </label>

            <label className="param-cell avatar-span-2">
              <span>动作与表情风格提示词</span>
              <input
                type="text"
                className="glass-input"
                value={editMotion}
                onChange={(e) => setEditMotion(e.target.value)}
                disabled={editSaving}
              />
            </label>

            <label className="param-cell">
              <span>备注</span>
              <input
                type="text"
                className="glass-input"
                value={editDesc}
                onChange={(e) => setEditDesc(e.target.value)}
                disabled={editSaving}
              />
            </label>
          </div>

          <div className="avatar-edit-sections">
            {/* Section A: Voice Binding for Breeze TTS 2 Cloning */}
            {(() => {
              const matchedSaved =
                !editVoiceFile && editVoiceAssetId
                  ? savedVoices.find((v) => v.refAssetId === editVoiceAssetId) ?? null
                  : null;
              const matchedRawAsset =
                !editVoiceFile && editVoiceAssetId && !matchedSaved
                  ? audioAssets.find((a) => a.id === editVoiceAssetId) ?? null
                  : null;
              const isCustomAudioActive = Boolean(editVoiceFile || matchedRawAsset);
              const cleanAudioAssets = audioAssets.filter(
                (a) =>
                  !savedVoices.some((v) => v.refAssetId === a.id) &&
                  (!isIntermediateVoiceAsset(a) || a.id === editVoiceAssetId),
              );
              const audioSrc =
                editVoiceFileUrl ||
                matchedSaved?.refAudioUrl ||
                matchedSaved?.auditionAudioUrl ||
                matchedRawAsset?.previewUrl ||
                (editVoiceAssetId === editingProfile.voiceAssetId
                  ? editingProfile.voiceAssetUrl
                  : null);

              return (
                <div className="avatar-edit-box">
                  <div className="avatar-edit-box-head">
                    <strong>绑定形象音色（Breeze TTS 2 · Agent 自动调用）</strong>
                    {(editVoiceAssetId || editVoiceFile) ? (
                      <button
                        type="button"
                        className="btn-ghost btn-xs danger-text"
                        onClick={() => {
                          setEditVoiceAssetId('');
                          setEditVoiceRefText('');
                          setEditVoiceFile(null);
                          if (editVoiceFileUrl?.startsWith('blob:')) {
                            URL.revokeObjectURL(editVoiceFileUrl);
                          }
                          setEditVoiceFileUrl(null);
                        }}
                      >
                        解绑音色
                      </button>
                    ) : null}
                  </div>

                  {savedVoices.length > 0 ? (
                    <div className="avatar-saved-voices-block">
                      <span className="avatar-saved-voices-label">
                        已做好的成品音色（已自动配套精修参考音频与准确台词）
                      </span>
                      <div className="avatar-saved-voices-chips">
                        {savedVoices.map((v) => {
                          const isSelected = Boolean(matchedSaved && matchedSaved.id === v.id);
                          return (
                            <button
                              key={v.id}
                              type="button"
                              className={`avatar-saved-voice-chip ${isSelected ? 'is-selected' : ''}`}
                              onClick={() => handleApplySavedVoiceToEdit(v)}
                              disabled={editSaving}
                              title={v.refText || v.name}
                            >
                              <span className="avatar-saved-voice-name">{v.name}</span>
                              {v.sceneLabel ? (
                                <span className="avatar-saved-voice-scene">{v.sceneLabel}</span>
                              ) : null}
                              {isSelected ? (
                                <span className="avatar-saved-voice-badge">
                                  <IconCheck />
                                  已绑定
                                </span>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div className="muted" style={{ fontSize: 12 }}>
                      暂无已保存的成品音色，可在下方「Breeze TTS 2 语音工作室」录制克隆音色，或展开下方高级选项临时上传音频。
                    </div>
                  )}

                  {matchedSaved ? (
                    <div className="avatar-bound-voice-summary">
                      <div className="avatar-bound-voice-meta">
                        <span className="avatar-bound-voice-tag">已绑定成品音色</span>
                        <span className="avatar-bound-voice-excerpt" title={editVoiceRefText}>
                          配套台词：{editVoiceRefText || matchedSaved.refText || '已自动关联'}
                        </span>
                      </div>
                      {audioSrc ? (
                        <audio controls src={audioSrc} className="avatar-inline-audio" />
                      ) : null}
                    </div>
                  ) : isCustomAudioActive ? (
                    <div className="avatar-bound-voice-summary is-custom">
                      <div className="avatar-bound-voice-meta">
                        <span className="avatar-bound-voice-tag is-custom">自定义参考音频</span>
                        <span className="avatar-bound-voice-excerpt">
                          {editVoiceFile?.name || matchedRawAsset?.name || editVoiceAssetId}
                        </span>
                      </div>
                      {audioSrc ? (
                        <audio controls src={audioSrc} className="avatar-inline-audio" />
                      ) : null}
                    </div>
                  ) : null}

                  <details
                    key={`${editingProfile.id}-${isCustomAudioActive ? 'custom' : 'saved'}`}
                    className="custom-ref-disclosure avatar-custom-voice-disclosure"
                    open={isCustomAudioActive || savedVoices.length === 0}
                  >
                    <summary className="custom-ref-summary">
                      <span className="custom-ref-summary-label">
                        高级：改用本地上传或自定义参考音频（将替代上方音色）
                      </span>
                      <span className="muted">
                        {isCustomAudioActive ? '当前生效' : '未启用'}
                      </span>
                    </summary>

                    <div className="avatar-custom-voice-body">
                      <div className="avatar-edit-voice-row">
                        <label className="btn-glass btn-sm file-label">
                          上传本地音频 (WAV/MP3)
                          <input
                            type="file"
                            accept="audio/wav,audio/mpeg,audio/mp3,audio/x-m4a,audio/*"
                            onChange={handleEditVoiceUpload}
                            disabled={editSaving}
                          />
                        </label>

                        <select
                          className="glass-select select-sm"
                          aria-label="从项目外部音频中选择自定义参考语音"
                          value={isCustomAudioActive && !editVoiceFile ? editVoiceAssetId : ''}
                          onChange={(e) => {
                            const nextAssetId = e.target.value;
                            setEditVoiceFile(null);
                            if (editVoiceFileUrl?.startsWith('blob:')) {
                              URL.revokeObjectURL(editVoiceFileUrl);
                            }
                            setEditVoiceFileUrl(null);
                            setEditVoiceAssetId(nextAssetId);
                            setEditVoiceRefText('');
                          }}
                          disabled={editSaving}
                        >
                          <option value="">
                            {cleanAudioAssets.length > 0
                              ? '或选择其他独立音频素材...'
                              : '暂无其他独立音频素材'}
                          </option>
                          {cleanAudioAssets.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name}
                              {a.durationMs ? ` · ${(a.durationMs / 1000).toFixed(1)}s` : ''}
                            </option>
                          ))}
                        </select>
                      </div>

                      <label className="param-cell" style={{ marginTop: 8 }}>
                        <span>对应台词文本（与当前音频一致，用于提升 Breeze 克隆还原度）</span>
                        <input
                          type="text"
                          className="glass-input"
                          placeholder="输入该参考音频里说的原话..."
                          value={editVoiceRefText}
                          onChange={(e) => setEditVoiceRefText(e.target.value)}
                          disabled={editSaving}
                        />
                      </label>
                    </div>
                  </details>
                </div>
              );
            })()}

            {/* Section B: Auxiliary Looks */}
            <div className="avatar-edit-box">
              <div className="avatar-edit-box-head">
                <strong>
                  辅助形象 / 多造型参考图（{editLookIds.length + editNewLookFiles.length}/6）
                </strong>
                <label className="btn-glass btn-xs file-label">
                  + 添加辅助形象图
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    multiple
                    onChange={handleEditAddLooks}
                    disabled={editSaving}
                  />
                </label>
              </div>

              {editLookIds.length === 0 && editNewLookFiles.length === 0 ? (
                <div className="muted" style={{ fontSize: 12 }}>
                  暂无辅助形象图。可上传该人物在不同服装、光线或角度下的半身照，统一归档到该形象的本地目录。
                </div>
              ) : (
                <div className="avatar-edit-looks-grid">
                  {editLookIds.map((lookId, idx) => (
                    <div key={lookId} className="avatar-look-thumb-box">
                      {editLookUrlMap[lookId] ? (
                        <img src={editLookUrlMap[lookId]} alt={`辅助造型 ${idx + 1}`} />
                      ) : (
                        <span className="muted">{lookId.slice(-6)}</span>
                      )}
                      <button
                        type="button"
                        className="avatar-look-remove"
                        title="移除此辅助形象"
                        onClick={() =>
                          setEditLookIds((prev) => prev.filter((id) => id !== lookId))
                        }
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  {editNewLookUrls.map((url, idx) => (
                    <div key={url} className="avatar-look-thumb-box is-new">
                      <img src={url} alt={`待上传造型 ${idx + 1}`} />
                      <span className="avatar-look-new-tag">新增</span>
                      <button
                        type="button"
                        className="avatar-look-remove"
                        title="取消此待上传图片"
                        onClick={() => {
                          URL.revokeObjectURL(url);
                          setEditNewLookUrls((prev) => prev.filter((_, i) => i !== idx));
                          setEditNewLookFiles((prev) => prev.filter((_, i) => i !== idx));
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="avatar-form-footer">
            <div className="avatar-form-actions">
              {editingProfile.voiceAssetId && onUseVoiceForClone ? (
                <button
                  type="button"
                  className="btn-glass btn-sm"
                  onClick={() =>
                    onUseVoiceForClone(
                      editingProfile.voiceAssetId!,
                      editVoiceRefText || editingProfile.voiceRefText || '',
                    )
                  }
                >
                  带入步骤 2 Breeze 声音克隆
                </button>
              ) : null}
            </div>
            <div className="avatar-form-actions">
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={editSaving}
                onClick={() => setEditingId(null)}
              >
                取消
              </button>
              <button type="submit" className="btn-glow btn-sm" disabled={editSaving}>
                {editSaving ? editStage || '保存中...' : '保存形象设置并归档'}
              </button>
            </div>
          </div>
        </form>
      ) : null}

      {/* Inline Archive & Agent Log Inspector */}
      {inspectedProfile ? (
        <div className="avatar-inspector" role="region" aria-label="形象存档详情">
          <div className="avatar-inspector-head">
            <div>
              <strong>{inspectedProfile.name}</strong>
              <span className="muted"> · {inspectedProfile.id}</span>
            </div>
            <div className="avatar-inspector-actions">
              <button
                type="button"
                className="btn-ghost btn-xs danger-text"
                disabled={busyId === inspectedProfile.id}
                onClick={() => handleDelete(inspectedProfile)}
              >
                {confirmDeleteId === inspectedProfile.id ? '再次点击确认删除' : '删除本地档案'}
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setInspectedId(null)}
              >
                关闭
              </button>
            </div>
          </div>

          <div className="avatar-inspector-grid">
            <div className="avatar-inspector-meta">
              <div className="inspector-kv">
                <span className="muted">本地存档目录</span>
                <code>{inspectedProfile.localArchiveDir || '—'}</code>
              </div>
              <div className="inspector-kv">
                <span className="muted">HeyGen 资产 ID</span>
                <code>{inspectedProfile.heygenAssetId || '未同步（配置 Key 后点击 Agent 配置）'}</code>
              </div>
              {inspectedProfile.heygenAvatarId ? (
                <div className="inspector-kv">
                  <span className="muted">HeyGen Avatar ID</span>
                  <code>{inspectedProfile.heygenAvatarId}</code>
                </div>
              ) : null}
              <div className="inspector-kv">
                <span className="muted">动作提示词</span>
                <span>{inspectedProfile.motionPrompt || '默认'}</span>
              </div>
              {inspectedProfile.voiceAssetUrl ? (
                <div className="inspector-kv">
                  <span className="muted">
                    已归档参考人声（Breeze 声音克隆）
                    {inspectedProfile.voiceRefText ? ` · 文本：「${inspectedProfile.voiceRefText}」` : ''}
                  </span>
                  <audio controls src={inspectedProfile.voiceAssetUrl} className="avatar-inline-audio" />
                  {inspectedProfile.voiceAssetId && onUseVoiceForClone ? (
                    <button
                      type="button"
                      className="btn-glass btn-xs"
                      style={{ alignSelf: 'flex-start', marginTop: 4 }}
                      onClick={() =>
                        onUseVoiceForClone(
                          inspectedProfile.voiceAssetId!,
                          inspectedProfile.voiceRefText || '',
                        )
                      }
                    >
                      立即带入步骤 2 Breeze 克隆音色
                    </button>
                  ) : null}
                </div>
              ) : null}
              {inspectedProfile.lookImageUrls.length > 0 ? (
                <div className="inspector-kv">
                  <span className="muted">辅助造型参考图</span>
                  <div className="avatar-look-strip compact">
                    {inspectedProfile.lookImageUrls.map((url, idx) => (
                      <img key={url} src={url} alt={`造型 ${idx + 1}`} />
                    ))}
                  </div>
                </div>
              ) : null}
            </div>

            <div className="avatar-inspector-logs">
              <div className="muted">Agent 自动配置记录</div>
              {inspectedProfile.agentLogs.length === 0 ? (
                <div className="muted">尚未执行自动配置</div>
              ) : (
                <ol className="avatar-log-list">
                  {inspectedProfile.agentLogs.map((log, idx) => (
                    <li key={`${log.step}-${idx}`} className={`log-${log.status}`}>
                      <span className="log-step-name">{log.step}</span>
                      <span className="log-step-detail">{log.detail}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
};
