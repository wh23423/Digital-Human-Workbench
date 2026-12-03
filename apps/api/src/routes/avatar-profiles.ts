import express from 'express';
import { z } from 'zod';
import { db } from '../db.js';
import {
  configureAvatarProfile,
  createAvatarProfile,
  deleteAvatarProfile,
  ensureAssetInProject,
  getAvatarProfile,
  listAvatarProfiles,
  setDefaultAvatarProfile,
  updateAvatarProfile,
} from '../providers/avatar-profiles.js';

export const avatarProfilesRouter: express.Router = express.Router();

const createProfileSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, '形象名称不能为空').max(80),
  description: z.string().trim().max(300).optional(),
  primaryImageAssetId: z.string().trim().min(1, '必须指定主形象照素材'),
  lookAssetIds: z.array(z.string().trim().min(1)).max(6).optional(),
  voiceAssetId: z.string().trim().min(1).nullable().optional(),
  voiceRefText: z.string().trim().max(500).optional(),
  defaultModel: z.enum(['heygen-avatar-6-turbo', 'heygen-avatar-6']).optional(),
  defaultResolution: z.enum(['1080p', '2k']).optional(),
  motionPrompt: z.string().trim().max(300).optional(),
  autoConfigure: z.boolean().optional(),
  setAsDefault: z.boolean().optional(),
});

const updateProfileSchema = z.object({
  name: z.string().trim().min(1, '形象名称不能为空').max(80).optional(),
  description: z.string().trim().max(300).optional(),
  primaryImageAssetId: z.string().trim().min(1).optional(),
  lookAssetIds: z.array(z.string().trim().min(1)).max(6).optional(),
  voiceAssetId: z.string().trim().min(1).nullable().optional(),
  voiceRefText: z.string().trim().max(500).optional(),
  defaultModel: z.enum(['heygen-avatar-6-turbo', 'heygen-avatar-6']).optional(),
  defaultResolution: z.enum(['1080p', '2k']).optional(),
  motionPrompt: z.string().trim().max(300).optional(),
  reconfigure: z.boolean().optional(),
});

avatarProfilesRouter.get('/', (req, res) => {
  const projectId = req.query.projectId
    ? String(req.query.projectId)
    : 'proj_default';
  const profiles = listAvatarProfiles(projectId);
  res.json({ profiles });
});

avatarProfilesRouter.get('/:profileId', (req, res) => {
  const profile = getAvatarProfile(req.params.profileId);
  if (!profile) {
    res.status(404).json({ error: 'Avatar profile not found' });
    return;
  }
  res.json({ profile });
});

avatarProfilesRouter.post('/', async (req, res) => {
  const parsed = createProfileSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid avatar profile payload',
      details: parsed.error.flatten(),
    });
    return;
  }

  try {
    const result = await createAvatarProfile(parsed.data);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

avatarProfilesRouter.put('/:profileId', async (req, res) => {
  const parsed = updateProfileSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid avatar profile update payload',
      details: parsed.error.flatten(),
    });
    return;
  }

  try {
    const result = await updateAvatarProfile(req.params.profileId, parsed.data);
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.includes('找不到') ? 404 : 400;
    res.status(status).json({ error: msg });
  }
});

avatarProfilesRouter.post('/:profileId/configure', async (req, res) => {
  try {
    const setAsDefault =
      typeof req.body?.setAsDefault === 'boolean'
        ? req.body.setAsDefault
        : undefined;
    const result = await configureAvatarProfile(req.params.profileId, {
      setAsDefault,
    });
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.includes('找不到') ? 404 : 400;
    res.status(status).json({ error: msg });
  }
});

avatarProfilesRouter.post('/:profileId/use-in-project', (req, res) => {
  const projectId = String(req.body?.projectId || '').trim();
  if (!projectId) {
    res.status(400).json({ error: '请指定 projectId' });
    return;
  }
  const project = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
  if (!project) {
    res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: '项目不存在' });
    return;
  }
  const profile = getAvatarProfile(req.params.profileId);
  if (!profile) {
    res.status(404).json({ error: '找不到形象档案' });
    return;
  }
  try {
    const portraitAssetId = ensureAssetInProject(projectId, profile.primaryImageAssetId);
    const lookAssetIds = profile.lookAssetIds.map((id) => {
      try {
        return ensureAssetInProject(projectId, id);
      } catch {
        return null;
      }
    }).filter((id): id is string => Boolean(id));
    let voiceAssetId: string | null = null;
    if (profile.voiceAssetId) {
      try {
        voiceAssetId = ensureAssetInProject(projectId, profile.voiceAssetId);
      } catch {
        voiceAssetId = null;
      }
    }
    res.json({
      profile,
      projectId,
      portraitAssetId,
      lookAssetIds,
      voiceAssetId,
      reused: portraitAssetId !== profile.primaryImageAssetId || profile.projectId !== projectId,
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

avatarProfilesRouter.post('/:profileId/set-default', (req, res) => {
  const profile = setDefaultAvatarProfile(req.params.profileId);
  if (!profile) {
    res.status(404).json({ error: 'Avatar profile not found' });
    return;
  }
  res.json({ profile });
});

avatarProfilesRouter.delete('/:profileId', (req, res) => {
  const deleted = deleteAvatarProfile(req.params.profileId);
  if (!deleted) {
    res.status(404).json({ error: 'Avatar profile not found' });
    return;
  }
  res.json({ deleted: true });
});
