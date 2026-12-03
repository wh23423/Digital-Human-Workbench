import fs from 'node:fs';
import express from 'express';
import { z } from 'zod';
import { db } from '../db.js';
import {
  BreezeCloudApiError,
  clearBreezeCloudConfig,
  createBreezeCloudClonePreview,
  createBreezeCloudDesignPreview,
  deleteBreezeCloudVoice,
  getBreezeCloudPreflight,
  getBreezeCloudStatus,
  hasEffectiveBreezeCloudKey,
  listBreezeCloudModels,
  listBreezeCloudVoices,
  saveBreezeCloudConfig,
  saveBreezeCloudVoicePreview,
  verifyBreezeCloudCredentials,
} from '../providers/breeze-cloud.js';
import { resolveStoragePath } from '../storage.js';
import { mapAssetRow } from './workbench.js';

export const breezeCloudRouter: express.Router = express.Router();

const modelSchema = z.enum(['breeze-tts-2', 'breeze-tts-2-multilingual']);

const updateConfigSchema = z.object({
  apiKey: z.string().trim().min(1, 'apiKey cannot be empty').optional(),
  baseUrl: z.string().trim().optional(),
  defaultModel: modelSchema.optional(),
  defaultVoiceId: z.string().trim().optional(),
  verify: z.boolean().optional(),
});

const verifySchema = z.object({
  apiKey: z.string().trim().min(1, 'apiKey cannot be empty').optional(),
  baseUrl: z.string().trim().optional(),
});

const preflightQuerySchema = z.object({
  text: z.string().optional(),
  modelId: modelSchema.optional(),
});

const designPreviewSchema = z.object({
  voiceDescription: z.string().trim().min(3, '音色描述至少需要 3 个字符').max(500),
  text: z.string().trim().min(3, '试听文案至少需要 3 个字符').max(500).optional(),
  modelId: modelSchema.optional(),
  languageCode: z.string().trim().length(2).optional(),
  guidanceScale: z.number().min(1).max(10).optional(),
  previewCount: z.number().int().min(1).max(3).optional(),
});

const clonePreviewSchema = z.object({
  projectId: z.string().trim().min(1).default('proj_default'),
  assetId: z.string().trim().min(1),
  name: z.string().trim().max(80).optional(),
  description: z.string().trim().max(500).optional(),
  referenceLanguageCode: z.enum(['zh']).optional(),
  removeBackgroundNoise: z.boolean().optional(),
});

const saveVoiceSchema = z.object({
  generatedVoiceId: z.string().trim().min(1),
  voiceName: z.string().trim().min(1, '请填写云端音色名称').max(80),
  voiceDescription: z.string().trim().max(1000).optional(),
  languageCode: z.string().trim().length(2).default('zh'),
  gender: z.enum(['male', 'female', 'neutral']).nullable().optional(),
  age: z.enum(['child', 'young', 'middle_aged', 'old']).nullable().optional(),
  tone: z.array(z.string().trim().min(1)).max(3).optional(),
  accent: z.string().trim().nullable().optional(),
  tags: z.array(z.string().trim().min(1)).max(20).optional(),
});

function sendBreezeCloudRouteError(res: express.Response, err: unknown): void {
  if (err instanceof BreezeCloudApiError) {
    res.status(err.statusCode).json({
      error: err.message,
      errorCode: err.code,
      ...(err.requestId ? { requestId: err.requestId } : {}),
      ...(err.retryAfterSec !== undefined
        ? { details: { retryAfterSec: err.retryAfterSec } }
        : {}),
    });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  res.status(500).json({ error: msg });
}

breezeCloudRouter.get('/status', async (_req, res) => {
  try {
    const status = await getBreezeCloudStatus();
    res.json(status);
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.put('/config', async (req, res) => {
  const parsed = updateConfigSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid Breeze Cloud config payload',
      details: parsed.error.flatten(),
    });
    return;
  }

  const hasField =
    Boolean(parsed.data.apiKey) ||
    Boolean(parsed.data.baseUrl) ||
    Boolean(parsed.data.defaultModel) ||
    Boolean(parsed.data.defaultVoiceId);
  if (!hasField) {
    res.status(400).json({
      code: 'EMPTY_CONFIG',
      error: '请至少提供 apiKey 或其他 Breeze 云端配置字段',
    });
    return;
  }

  try {
    const shouldVerify = parsed.data.verify !== false;
    const hadExistingKey = hasEffectiveBreezeCloudKey();

    // K-05: If an existing key is already saved and caller supplies a new key with verify=true,
    // verify first so an invalid key does not overwrite the working key.
    if (shouldVerify && hadExistingKey && parsed.data.apiKey) {
      const candidateStatus = await verifyBreezeCloudCredentials({
        apiKey: parsed.data.apiKey,
        baseUrl: parsed.data.baseUrl,
      });
      if (!candidateStatus.loggedIn) {
        res.json({
          saved: false,
          verified: false,
          preservedExistingKey: true,
          status: candidateStatus,
        });
        return;
      }
    }

    const savedConfig = saveBreezeCloudConfig({
      apiKey: parsed.data.apiKey,
      baseUrl: parsed.data.baseUrl,
      defaultModel: parsed.data.defaultModel,
      defaultVoiceId: parsed.data.defaultVoiceId,
    });

    if (shouldVerify) {
      const status = await getBreezeCloudStatus();
      res.json({
        saved: true,
        verified: status.loggedIn,
        status,
      });
      return;
    }

    res.json({
      saved: true,
      verified: false,
      status: {
        status: savedConfig.configured ? 'query_failed' : 'unconfigured',
        loggedIn: false,
        readyToGenerate: false,
        message: savedConfig.configured
          ? '配置已保存（未执行在线校验）'
          : '尚未配置 Breeze 云端 API Key',
        checkedAt: new Date().toISOString(),
        config: savedConfig,
      },
    });
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.post('/verify', async (req, res) => {
  const parsed = verifySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid Breeze Cloud verify payload',
      details: parsed.error.flatten(),
    });
    return;
  }

  try {
    const status = await verifyBreezeCloudCredentials({
      apiKey: parsed.data.apiKey,
      baseUrl: parsed.data.baseUrl,
    });
    res.json(status);
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.delete('/config', async (_req, res) => {
  try {
    clearBreezeCloudConfig();
    const status = await getBreezeCloudStatus();
    res.json({
      cleared: true,
      status,
    });
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.get('/preflight', async (req, res) => {
  const parsed = preflightQuerySchema.safeParse(req.query ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid Breeze Cloud preflight query',
      details: parsed.error.flatten(),
    });
    return;
  }

  try {
    const preflight = await getBreezeCloudPreflight({
      text: parsed.data.text,
      modelId: parsed.data.modelId,
    });
    res.json(preflight);
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.get('/models', async (_req, res) => {
  try {
    const models = await listBreezeCloudModels();
    res.json({ models });
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.get('/voices', async (req, res) => {
  try {
    const voiceTypeRaw = req.query.voiceType ? String(req.query.voiceType) : 'all';
    const voiceType =
      voiceTypeRaw === 'default' || voiceTypeRaw === 'personal' ? voiceTypeRaw : 'all';
    const page = req.query.page ? Number(req.query.page) : 1;
    const pageSize = req.query.pageSize ? Number(req.query.pageSize) : 50;

    const list = await listBreezeCloudVoices({
      search: req.query.search ? String(req.query.search) : undefined,
      languageCode: req.query.languageCode ? String(req.query.languageCode) : undefined,
      primaryCategoryCode: req.query.primaryCategoryCode
        ? String(req.query.primaryCategoryCode)
        : undefined,
      gender: req.query.gender ? String(req.query.gender) : undefined,
      accent: req.query.accent ? String(req.query.accent) : undefined,
      voiceType,
      sort: req.query.sort ? String(req.query.sort) : undefined,
      sortDirection: req.query.sortDirection === 'asc' ? 'asc' : 'desc',
      page: Number.isFinite(page) && page >= 1 ? page : 1,
      pageSize: Number.isFinite(pageSize) && pageSize >= 1 ? pageSize : 50,
      favoritesOnly: req.query.favoritesOnly === 'true',
      refresh: req.query.refresh === 'true',
    });
    res.json(list);
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.post('/voices/design-preview', async (req, res) => {
  const parsed = designPreviewSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid design preview payload',
      details: parsed.error.flatten(),
    });
    return;
  }

  try {
    const result = await createBreezeCloudDesignPreview(parsed.data);
    res.json(result);
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.post('/voices/clone-preview', async (req, res) => {
  const parsed = clonePreviewSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid clone preview payload',
      details: parsed.error.flatten(),
    });
    return;
  }

  const row = db
    .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
    .get(parsed.data.assetId, parsed.data.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: `找不到音频素材：${parsed.data.assetId}` });
    return;
  }
  const asset = mapAssetRow(row);
  const filePath = resolveStoragePath(asset.storageKey);
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: '参考音频文件在本地磁盘中不存在' });
    return;
  }

  try {
    const result = await createBreezeCloudClonePreview({
      filePath,
      filename: asset.name,
      mimeType: asset.mimeType,
      name: parsed.data.name,
      description: parsed.data.description,
      referenceLanguageCode: parsed.data.referenceLanguageCode,
      removeBackgroundNoise: parsed.data.removeBackgroundNoise,
      fetchPreviewAudio: true,
    });
    res.json(result);
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.post('/voices/save', async (req, res) => {
  const parsed = saveVoiceSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid save voice payload',
      details: parsed.error.flatten(),
    });
    return;
  }

  try {
    const voice = await saveBreezeCloudVoicePreview(parsed.data);
    res.status(201).json({ voice });
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});

breezeCloudRouter.delete('/voices/:voiceId', async (req, res) => {
  try {
    const result = await deleteBreezeCloudVoice(req.params.voiceId);
    res.json(result);
  } catch (err) {
    sendBreezeCloudRouteError(res, err);
  }
});
