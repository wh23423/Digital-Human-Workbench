import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AvatarProfileConfigureResponse,
  AvatarProfileCreateRequest,
  AvatarProfileQualityCheck,
  AvatarProfileRecord,
  AvatarProfileStatus,
  AvatarProfileStepLog,
  AvatarProfileUpdateRequest,
  HeyGenAvatarModel,
  HeyGenResolution,
} from '@dh/shared';
import { config } from '../config.js';
import { db } from '../db.js';
import { createDownloadUrl, resolveStoragePath } from '../storage.js';
import { syncAvatarProfileToHeyGen } from './heygen.js';

interface AssetRow {
  id: string;
  project_id: string;
  kind: string;
  name: string;
  mime_type: string;
  storage_key: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  status: string;
}

interface AvatarProfileRow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  primary_image_asset_id: string;
  look_asset_ids_json: string;
  voice_asset_id: string | null;
  voice_ref_text?: string | null;
  default_model: string;
  default_resolution: string;
  motion_prompt: string;
  status: string;
  is_default: number;
  heygen_asset_id: string | null;
  heygen_avatar_id: string | null;
  local_archive_dir: string;
  quality_check_json: string | null;
  agent_logs_json: string;
  last_configured_at: string | null;
  created_at: string;
  updated_at: string;
}

function getAssetRow(assetId: string): AssetRow | null {
  const row = db
    .prepare('SELECT * FROM assets WHERE id = ?')
    .get(assetId) as AssetRow | undefined;
  return row ?? null;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function buildAssetPreviewUrl(assetId: string | null | undefined): string | null {
  if (!assetId) return null;
  const asset = getAssetRow(assetId);
  if (!asset || !asset.storage_key) return null;
  return createDownloadUrl(asset.storage_key, 3600);
}

function mapAvatarProfileRow(row: AvatarProfileRow): AvatarProfileRecord {
  const lookIds = safeJsonParse<string[]>(row.look_asset_ids_json, []);
  const lookUrls = lookIds
    .map((id) => buildAssetPreviewUrl(id))
    .filter((u): u is string => Boolean(u));

  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description || '',
    primaryImageAssetId: row.primary_image_asset_id,
    primaryImageUrl: buildAssetPreviewUrl(row.primary_image_asset_id),
    lookAssetIds: lookIds,
    lookImageUrls: lookUrls,
    voiceAssetId: row.voice_asset_id ?? null,
    voiceAssetUrl: buildAssetPreviewUrl(row.voice_asset_id),
    voiceRefText: row.voice_ref_text || '',
    defaultModel:
      row.default_model === 'heygen-avatar-6'
        ? 'heygen-avatar-6'
        : 'heygen-avatar-6-turbo',
    defaultResolution: row.default_resolution === '2k' ? '2k' : '1080p',
    motionPrompt: row.motion_prompt || '',
    status: (row.status as AvatarProfileStatus) || 'draft',
    isDefault: Boolean(row.is_default),
    heygenAssetId: row.heygen_asset_id ?? null,
    heygenAvatarId: row.heygen_avatar_id ?? null,
    localArchiveDir: row.local_archive_dir || '',
    qualityCheck: safeJsonParse<AvatarProfileQualityCheck | null>(
      row.quality_check_json,
      null,
    ),
    agentLogs: safeJsonParse<AvatarProfileStepLog[]>(row.agent_logs_json, []),
    lastConfiguredAt: row.last_configured_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listAvatarProfiles(
  projectId = 'proj_default',
  options?: { scope?: 'all' | 'project' },
): AvatarProfileRecord[] {
  const rows =
    options?.scope === 'project'
      ? (db
          .prepare(
            'SELECT * FROM avatar_profiles WHERE project_id = ? ORDER BY is_default DESC, updated_at DESC',
          )
          .all(projectId) as unknown as AvatarProfileRow[])
      : (db
          .prepare(
            `SELECT * FROM avatar_profiles
             ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END, is_default DESC, updated_at DESC`,
          )
          .all(projectId) as unknown as AvatarProfileRow[]);
  return rows.map(mapAvatarProfileRow);
}

export function getAvatarProfile(profileId: string): AvatarProfileRecord | null {
  const row = db
    .prepare('SELECT * FROM avatar_profiles WHERE id = ?')
    .get(profileId) as AvatarProfileRow | undefined;
  return row ? mapAvatarProfileRow(row) : null;
}

export function getDefaultAvatarProfile(
  projectId = 'proj_default',
): AvatarProfileRecord | null {
  const row = db
    .prepare(
      `SELECT * FROM avatar_profiles
       WHERE is_default = 1
       ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
    )
    .get(projectId) as AvatarProfileRow | undefined;
  return row ? mapAvatarProfileRow(row) : null;
}

export function ensureAssetInProject(projectId: string, assetId: string): string {
  const src = db.prepare('SELECT * FROM assets WHERE id = ?').get(assetId) as
    | Record<string, unknown>
    | undefined;
  if (!src) {
    throw new Error(`找不到素材：${assetId}`);
  }
  if (String(src.status) !== 'ready') {
    throw new Error('素材尚未就绪，不能跨项目复用');
  }
  if (String(src.project_id) === projectId) return assetId;

  const sourceKey = String(src.storage_key);
  const existing = db
    .prepare(
      `SELECT id FROM assets
       WHERE project_id = ? AND storage_key = ? AND status = 'ready'
       LIMIT 1`,
    )
    .get(projectId, sourceKey) as { id: string } | undefined;
  if (existing) return existing.id;

  const sha = String(src.sha256 || '');
  if (sha) {
    const sameBytes = db
      .prepare(
        `SELECT id FROM assets
         WHERE project_id = ? AND sha256 = ? AND kind = ? AND status = 'ready'
         LIMIT 1`,
      )
      .get(projectId, sha, String(src.kind)) as { id: string } | undefined;
    if (sameBytes) return sameBytes.id;
  }

  const srcPath = resolveStoragePath(sourceKey);
  if (!fs.existsSync(srcPath)) {
    throw new Error('源素材文件已不存在，无法复用到其他项目');
  }
  const newId = `ast_${crypto.randomUUID().slice(0, 12)}`;
  const ext = path.extname(sourceKey);
  const newKey = `projects/${projectId}/assets/${newId}${ext}`;
  const destPath = resolveStoragePath(newKey);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(srcPath, destPath);

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO assets (
      id, project_id, kind, name, mime_type, storage_key, sha256, size_bytes,
      width, height, duration_ms, fps, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
  ).run(
    newId,
    projectId,
    String(src.kind),
    String(src.name),
    String(src.mime_type),
    newKey,
    String(src.sha256 || ''),
    Number(src.size_bytes || 0),
    src.width == null ? null : Number(src.width),
    src.height == null ? null : Number(src.height),
    src.duration_ms == null ? null : Number(src.duration_ms),
    src.fps == null ? null : Number(src.fps),
    now,
  );
  return newId;
}

export function findAvatarProfileByPrimaryAsset(
  projectId: string,
  primaryImageAssetId: string,
): AvatarProfileRecord | null {
  const row = db
    .prepare(
      `SELECT * FROM avatar_profiles
       WHERE project_id = ? AND primary_image_asset_id = ?
       ORDER BY is_default DESC, updated_at DESC LIMIT 1`,
    )
    .get(projectId, primaryImageAssetId) as AvatarProfileRow | undefined;
  return row ? mapAvatarProfileRow(row) : null;
}

export function updateAvatarProfileHeyGenAssetId(
  profileId: string,
  heygenAssetId: string,
): void {
  db.prepare(
    'UPDATE avatar_profiles SET heygen_asset_id = ?, updated_at = ? WHERE id = ?',
  ).run(heygenAssetId, new Date().toISOString(), profileId);
}

export function setDefaultAvatarProfile(
  profileId: string,
): AvatarProfileRecord | null {
  const row = db
    .prepare('SELECT * FROM avatar_profiles WHERE id = ?')
    .get(profileId) as AvatarProfileRow | undefined;
  if (!row) return null;

  const now = new Date().toISOString();
  db.prepare(
    'UPDATE avatar_profiles SET is_default = 0, updated_at = ? WHERE project_id = ?',
  ).run(now, row.project_id);
  db.prepare(
    'UPDATE avatar_profiles SET is_default = 1, updated_at = ? WHERE id = ?',
  ).run(now, profileId);

  const updated = getAvatarProfile(profileId);
  if (updated) {
    writeLocalArchiveManifest(updated);
  }
  return updated;
}

export function deleteAvatarProfile(profileId: string): boolean {
  const existing = getAvatarProfile(profileId);
  if (!existing) return false;

  db.prepare('DELETE FROM avatar_profiles WHERE id = ?').run(profileId);
  if (existing.localArchiveDir && fs.existsSync(existing.localArchiveDir)) {
    try {
      fs.rmSync(existing.localArchiveDir, { recursive: true, force: true });
    } catch {
      // non-fatal cleanup
    }
  }
  return true;
}

function writeLocalArchiveManifest(profile: AvatarProfileRecord): void {
  if (!profile.localArchiveDir) return;
  try {
    fs.mkdirSync(profile.localArchiveDir, { recursive: true });
    fs.writeFileSync(
      path.join(profile.localArchiveDir, 'profile.json'),
      JSON.stringify(profile, null, 2),
      'utf8',
    );
  } catch {
    // non-fatal manifest update
  }
}

function copyAssetIntoArchive(
  asset: AssetRow,
  archiveDir: string,
  targetBaseName: string,
): string | null {
  const srcPath = resolveStoragePath(asset.storage_key);
  if (!fs.existsSync(srcPath)) return null;
  const ext = path.extname(asset.name || srcPath) || '.bin';
  const dstPath = path.join(archiveDir, `${targetBaseName}${ext}`);
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.copyFileSync(srcPath, dstPath);
  return dstPath;
}

function runQualityCheck(primaryAsset: AssetRow): AvatarProfileQualityCheck {
  const warnings: string[] = [];
  const issues: string[] = [];
  const mimeType = primaryAsset.mime_type || '';

  if (!mimeType.startsWith('image/')) {
    issues.push(
      `主形象素材类型为 ${mimeType || '未知'}，HeyGen Avatar 6 直驱需要图片格式（JPG/PNG/WebP）。`,
    );
  }

  const width = primaryAsset.width ?? null;
  const height = primaryAsset.height ?? null;
  let aspectRatio: string | undefined;

  if (width && height) {
    const ratio = width / height;
    aspectRatio = `${width}×${height} (${ratio.toFixed(2)})`;
    if (width < 512 || height < 512) {
      warnings.push(
        `分辨率偏低（${width}×${height}），建议使用 720×1280 或 1080×1920 以上高清人像。`,
      );
    }
    if (ratio > 1.1) {
      warnings.push(
        '当前图片为横屏比例，竖屏口播（9:16）建议使用竖屏半身人像以获得最佳构图。',
      );
    }
  } else {
    warnings.push('未能读取图片宽高元数据，建议确认图片清晰无损坏。');
  }

  const sizeBytes = primaryAsset.size_bytes || 0;
  if (sizeBytes > 10 * 1024 * 1024) {
    warnings.push(
      `图片体积较大（${(sizeBytes / 1024 / 1024).toFixed(1)} MB），上传 HeyGen 时可能较慢，建议控制在 10MB 以内。`,
    );
  }

  return {
    passed: issues.length === 0,
    width,
    height,
    aspectRatio,
    fileSizeBytes: sizeBytes,
    mimeType,
    warnings,
    issues,
  };
}

export async function createAvatarProfile(
  input: AvatarProfileCreateRequest,
): Promise<AvatarProfileConfigureResponse> {
  const projectId = input.projectId || 'proj_default';
  const name = input.name.trim();
  if (!name) {
    throw new Error('形象名称不能为空');
  }

  const primaryAsset = getAssetRow(input.primaryImageAssetId);
  if (!primaryAsset) {
    throw new Error(`找不到主形象素材：${input.primaryImageAssetId}`);
  }

  const lookIds = Array.isArray(input.lookAssetIds)
    ? Array.from(new Set(input.lookAssetIds.filter((id) => id && id !== primaryAsset.id)))
    : [];

  const voiceAssetId = input.voiceAssetId ? String(input.voiceAssetId) : null;
  const defaultModel: HeyGenAvatarModel =
    input.defaultModel === 'heygen-avatar-6'
      ? 'heygen-avatar-6'
      : 'heygen-avatar-6-turbo';
  const defaultResolution: HeyGenResolution =
    input.defaultResolution === '2k' ? '2k' : '1080p';
  const motionPrompt =
    (input.motionPrompt ?? '').trim() ||
    '自然微笑、眼神专注镜头、适度点头与轻柔手势表达';

  const id = `avp_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  const archiveDir = path.join(config.storageDir, 'avatar-profiles', id);

  db.prepare(
    `INSERT INTO avatar_profiles (
      id, project_id, name, description,
      primary_image_asset_id, look_asset_ids_json, voice_asset_id, voice_ref_text,
      default_model, default_resolution, motion_prompt,
      status, is_default, local_archive_dir,
      agent_logs_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0, ?, '[]', ?, ?)`,
  ).run(
    id,
    projectId,
    name,
    (input.description ?? '').trim(),
    primaryAsset.id,
    JSON.stringify(lookIds),
    voiceAssetId,
    (input.voiceRefText ?? '').trim(),
    defaultModel,
    defaultResolution,
    motionPrompt,
    archiveDir,
    now,
    now,
  );

  if (input.autoConfigure !== false) {
    return configureAvatarProfile(id, {
      setAsDefault: input.setAsDefault !== false,
    });
  }

  if (input.setAsDefault) {
    setDefaultAvatarProfile(id);
  }

  const profile = getAvatarProfile(id)!;
  writeLocalArchiveManifest(profile);
  return {
    profile,
    configured: false,
    heygenSynced: false,
    message: '形象已创建并保存至本地档案（未执行 Agent 自动配置）。',
  };
}

export async function configureAvatarProfile(
  profileId: string,
  options?: { setAsDefault?: boolean },
): Promise<AvatarProfileConfigureResponse> {
  const row = db
    .prepare('SELECT * FROM avatar_profiles WHERE id = ?')
    .get(profileId) as AvatarProfileRow | undefined;
  if (!row) {
    throw new Error(`找不到形象档案：${profileId}`);
  }

  const primaryAsset = getAssetRow(row.primary_image_asset_id);
  if (!primaryAsset) {
    throw new Error(`主形象素材缺失：${row.primary_image_asset_id}`);
  }

  const logs: AvatarProfileStepLog[] = [];
  const archiveDir =
    row.local_archive_dir ||
    path.join(config.storageDir, 'avatar-profiles', profileId);

  // Step 1: Local Disk Archive
  const primaryArchived = copyAssetIntoArchive(primaryAsset, archiveDir, 'primary');
  const lookIds = safeJsonParse<string[]>(row.look_asset_ids_json, []);
  let copiedLooks = 0;
  lookIds.forEach((lookId, idx) => {
    const lookAsset = getAssetRow(lookId);
    if (lookAsset && copyAssetIntoArchive(lookAsset, archiveDir, `look-${idx + 1}`)) {
      copiedLooks += 1;
    }
  });
  let copiedVoice = false;
  if (row.voice_asset_id) {
    const voiceAsset = getAssetRow(row.voice_asset_id);
    if (voiceAsset && copyAssetIntoArchive(voiceAsset, archiveDir, 'voice-ref')) {
      copiedVoice = true;
    }
  }

  logs.push({
    step: '本地档案归档',
    status: primaryArchived ? 'done' : 'warning',
    detail: primaryArchived
      ? `已归档主形象照${copiedLooks > 0 ? ` + ${copiedLooks} 张造型参考图` : ''}${copiedVoice ? ' + 参考人声' : ''}至 ${archiveDir}`
      : '未能找到主形象原始文件，仅保存数据库索引。',
    at: new Date().toISOString(),
  });

  // Step 2: Quality Check
  const quality = runQualityCheck(primaryAsset);
  logs.push({
    step: 'HeyGen 形象规格体检',
    status: !quality.passed
      ? 'error'
      : quality.warnings.length > 0
        ? 'warning'
        : 'done',
    detail: !quality.passed
      ? quality.issues.join('；')
      : quality.warnings.length > 0
        ? `基础通过（${quality.aspectRatio || quality.mimeType}），提示：${quality.warnings.join('；')}`
        : `通过体检（${quality.aspectRatio || quality.mimeType}，适合 Avatar 6 驱动）`,
    at: new Date().toISOString(),
  });

  // Step 3: HeyGen Cloud Sync
  let nextStatus: AvatarProfileStatus = quality.passed ? 'local_ready' : 'sync_error';
  let heygenAssetId = row.heygen_asset_id;
  let heygenAvatarId = row.heygen_avatar_id;
  let heygenSynced = false;

  if (quality.passed && primaryArchived) {
    try {
      const syncRes = await syncAvatarProfileToHeyGen({
        name: row.name,
        primaryImagePath: primaryArchived,
        primaryImageMimeType: primaryAsset.mime_type,
        primaryImageFileName: primaryAsset.name || path.basename(primaryArchived),
      });
      if (syncRes.synced) {
        heygenSynced = true;
        heygenAssetId = syncRes.heygenAssetId ?? heygenAssetId;
        heygenAvatarId = syncRes.heygenAvatarId ?? heygenAvatarId;
        nextStatus = 'heygen_synced';
        logs.push({
          step: 'HeyGen v3 云端同步',
          status: 'done',
          detail: syncRes.note || '已同步至 HeyGen 云端。',
          at: new Date().toISOString(),
        });
      } else {
        nextStatus = 'local_ready';
        logs.push({
          step: 'HeyGen v3 云端同步',
          status: 'skipped',
          detail: syncRes.note || '未配置 HeyGen API Key，已保留本地就绪状态。',
          at: new Date().toISOString(),
        });
      }
    } catch (err) {
      nextStatus = 'sync_error';
      logs.push({
        step: 'HeyGen v3 云端同步',
        status: 'error',
        detail: `同步失败（本地档案仍可用）：${err instanceof Error ? err.message : String(err)}`,
        at: new Date().toISOString(),
      });
    }
  } else {
    logs.push({
      step: 'HeyGen v3 云端同步',
      status: 'skipped',
      detail: '规格体检未通过，已跳过云端上传。',
      at: new Date().toISOString(),
    });
  }

  // Step 4: Project default binding
  const shouldSetDefault = options?.setAsDefault !== false || Boolean(row.is_default);
  const now = new Date().toISOString();
  if (shouldSetDefault) {
    db.prepare(
      'UPDATE avatar_profiles SET is_default = 0, updated_at = ? WHERE project_id = ?',
    ).run(now, row.project_id);
  }

  db.prepare(
    `UPDATE avatar_profiles SET
      status = ?,
      is_default = ?,
      heygen_asset_id = ?,
      heygen_avatar_id = ?,
      local_archive_dir = ?,
      quality_check_json = ?,
      agent_logs_json = ?,
      last_configured_at = ?,
      updated_at = ?
     WHERE id = ?`,
  ).run(
    nextStatus,
    shouldSetDefault ? 1 : 0,
    heygenAssetId,
    heygenAvatarId,
    archiveDir,
    JSON.stringify(quality),
    JSON.stringify(logs),
    now,
    now,
    profileId,
  );

  if (shouldSetDefault) {
    logs.push({
      step: '绑定项目默认形象',
      status: 'done',
      detail: `已设为当前项目默认形象（${row.default_model} / ${row.default_resolution}），生成口播时自动启用。`,
      at: new Date().toISOString(),
    });
    db.prepare(
      'UPDATE avatar_profiles SET agent_logs_json = ?, updated_at = ? WHERE id = ?',
    ).run(JSON.stringify(logs), new Date().toISOString(), profileId);
  }

  const finalProfile = getAvatarProfile(profileId)!;
  writeLocalArchiveManifest(finalProfile);

  const message = heygenSynced
    ? `Agent 已完成「${finalProfile.name}」的本地归档、规格体检与 HeyGen 云端同步。`
    : nextStatus === 'local_ready'
      ? `Agent 已完成「${finalProfile.name}」的本地归档与项目绑定（配置 HeyGen Key 后可一键云端同步）。`
      : `「${finalProfile.name}」已完成本地归档，但规格或云端同步存在警告，请查看日志。`;

  return {
    profile: finalProfile,
    configured: true,
    heygenSynced,
    message,
  };
}

export async function updateAvatarProfile(
  profileId: string,
  patch: AvatarProfileUpdateRequest,
): Promise<AvatarProfileConfigureResponse> {
  const row = db
    .prepare('SELECT * FROM avatar_profiles WHERE id = ?')
    .get(profileId) as AvatarProfileRow | undefined;
  if (!row) {
    throw new Error(`找不到形象档案：${profileId}`);
  }

  const nextName = patch.name !== undefined ? patch.name.trim() : row.name;
  if (!nextName) {
    throw new Error('形象名称不能为空');
  }
  const nextDesc =
    patch.description !== undefined ? patch.description.trim() : row.description;
  const nextPrimaryId =
    patch.primaryImageAssetId !== undefined
      ? patch.primaryImageAssetId.trim()
      : row.primary_image_asset_id;
  if (!getAssetRow(nextPrimaryId)) {
    throw new Error(`找不到主形象素材：${nextPrimaryId}`);
  }

  const currentLookIds = safeJsonParse<string[]>(row.look_asset_ids_json, []);
  const nextLookIds =
    patch.lookAssetIds !== undefined
      ? Array.from(
          new Set(
            patch.lookAssetIds.filter((id) => id && id !== nextPrimaryId),
          ),
        )
      : currentLookIds;

  const nextVoiceAssetId =
    patch.voiceAssetId !== undefined
      ? patch.voiceAssetId
        ? String(patch.voiceAssetId)
        : null
      : row.voice_asset_id;
  const nextVoiceRefText =
    patch.voiceRefText !== undefined
      ? patch.voiceRefText.trim()
      : row.voice_ref_text || '';
  const nextModel: HeyGenAvatarModel =
    patch.defaultModel !== undefined
      ? patch.defaultModel === 'heygen-avatar-6'
        ? 'heygen-avatar-6'
        : 'heygen-avatar-6-turbo'
      : row.default_model === 'heygen-avatar-6'
        ? 'heygen-avatar-6'
        : 'heygen-avatar-6-turbo';
  const nextRes: HeyGenResolution =
    patch.defaultResolution !== undefined
      ? patch.defaultResolution === '2k'
        ? '2k'
        : '1080p'
      : row.default_resolution === '2k'
        ? '2k'
        : '1080p';
  const nextMotionPrompt =
    patch.motionPrompt !== undefined
      ? patch.motionPrompt.trim()
      : row.motion_prompt;

  const now = new Date().toISOString();
  const archiveDir =
    row.local_archive_dir ||
    path.join(config.storageDir, 'avatar-profiles', profileId);

  db.prepare(
    `UPDATE avatar_profiles SET
      name = ?,
      description = ?,
      primary_image_asset_id = ?,
      look_asset_ids_json = ?,
      voice_asset_id = ?,
      voice_ref_text = ?,
      default_model = ?,
      default_resolution = ?,
      motion_prompt = ?,
      updated_at = ?
     WHERE id = ?`,
  ).run(
    nextName,
    nextDesc,
    nextPrimaryId,
    JSON.stringify(nextLookIds),
    nextVoiceAssetId,
    nextVoiceRefText,
    nextModel,
    nextRes,
    nextMotionPrompt,
    now,
    profileId,
  );

  // Clean up stale auxiliary looks & voice files before syncing updated archive files
  if (fs.existsSync(archiveDir)) {
    try {
      for (const entry of fs.readdirSync(archiveDir)) {
        if (/^look-\d+\./i.test(entry) || /^voice-ref\./i.test(entry)) {
          fs.rmSync(path.join(archiveDir, entry), { force: true });
        }
      }
    } catch {
      // non-fatal cleanup
    }
  }

  // Sync updated auxiliary looks & reference voice into local archive folder
  nextLookIds.forEach((lookId, idx) => {
    const lookAsset = getAssetRow(lookId);
    if (lookAsset) {
      copyAssetIntoArchive(lookAsset, archiveDir, `look-${idx + 1}`);
    }
  });
  if (nextVoiceAssetId) {
    const voiceAsset = getAssetRow(nextVoiceAssetId);
    if (voiceAsset) {
      copyAssetIntoArchive(voiceAsset, archiveDir, 'voice-ref');
    }
  }

  const primaryChanged = nextPrimaryId !== row.primary_image_asset_id;
  if (patch.reconfigure || primaryChanged) {
    return configureAvatarProfile(profileId, {
      setAsDefault: Boolean(row.is_default),
    });
  }

  const updated = getAvatarProfile(profileId)!;
  writeLocalArchiveManifest(updated);
  return {
    profile: updated,
    configured: true,
    heygenSynced: updated.status === 'heygen_synced',
    message: `已保存形象「${updated.name}」的设置并更新本地存档（含 ${updated.lookAssetIds.length} 张辅助形象${updated.voiceAssetId ? ' · 已绑定 Breeze 克隆参考语音' : ''}）。`,
  };
}
