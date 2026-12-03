import express from 'express';
import { z } from 'zod';
import {
  HeyGenApiError,
  clearHeyGenConfig,
  getEffectiveHeyGenConfig,
  getHeyGenPreflight,
  getHeyGenStatus,
  listHeyGenAvatars,
  saveHeyGenConfig,
  verifyHeyGenCredentials,
} from '../providers/heygen.js';

export const heygenRouter: express.Router = express.Router();

const modelSchema = z.enum(['heygen-avatar-6-turbo', 'heygen-avatar-6']);
const resolutionSchema = z.enum(['1080p', '2k']);

const updateConfigSchema = z.object({
  apiKey: z.string().trim().min(1, 'apiKey cannot be empty').optional(),
  baseUrl: z.string().trim().optional(),
  defaultModel: modelSchema.optional(),
  defaultResolution: resolutionSchema.optional(),
  verify: z.boolean().optional(),
});

const verifySchema = z.object({
  apiKey: z.string().trim().min(1, 'apiKey cannot be empty').optional(),
  baseUrl: z.string().trim().optional(),
});

const preflightQuerySchema = z.object({
  durationSec: z.coerce.number().finite().default(5),
  clipDurations: z.string().optional(),
  model: modelSchema.optional(),
  resolution: resolutionSchema.optional(),
});

function sendHeyGenRouteError(res: express.Response, err: unknown): void {
  if (err instanceof HeyGenApiError) {
    res.status(err.statusCode).json({
      error: err.message,
      errorCode: err.code,
      ...(err.requestId ? { requestId: err.requestId } : {}),
      ...(err.docUrl ? { details: { docUrl: err.docUrl } } : {}),
    });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  res.status(500).json({ error: msg });
}

heygenRouter.get('/status', async (_req, res) => {
  try {
    const status = await getHeyGenStatus();
    res.json(status);
  } catch (err) {
    sendHeyGenRouteError(res, err);
  }
});

heygenRouter.put('/config', async (req, res) => {
  const parsed = updateConfigSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid HeyGen config payload',
      details: parsed.error.flatten(),
    });
    return;
  }

  try {
    const shouldVerify = parsed.data.verify !== false;
    const existing = getEffectiveHeyGenConfig();

    // K-05: If a valid key is already saved and caller supplies a new key with verify=true,
    // verify the candidate first so a bad key does not overwrite the working key.
    if (shouldVerify && existing.apiKey && parsed.data.apiKey) {
      const candidateStatus = await verifyHeyGenCredentials({
        apiKey: parsed.data.apiKey,
        baseUrl: parsed.data.baseUrl ?? existing.baseUrl,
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

    const savedConfig = saveHeyGenConfig({
      apiKey: parsed.data.apiKey,
      baseUrl: parsed.data.baseUrl,
      defaultModel: parsed.data.defaultModel,
      defaultResolution: parsed.data.defaultResolution,
    });

    if (shouldVerify) {
      const status = await getHeyGenStatus();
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
          : '尚未配置 HeyGen API Key',
        checkedAt: new Date().toISOString(),
        config: savedConfig,
      },
    });
  } catch (err) {
    sendHeyGenRouteError(res, err);
  }
});

heygenRouter.post('/verify', async (req, res) => {
  const parsed = verifySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid HeyGen verify payload',
      details: parsed.error.flatten(),
    });
    return;
  }

  try {
    const status = await verifyHeyGenCredentials({
      apiKey: parsed.data.apiKey,
      baseUrl: parsed.data.baseUrl,
    });
    res.json(status);
  } catch (err) {
    sendHeyGenRouteError(res, err);
  }
});

heygenRouter.delete('/config', async (_req, res) => {
  try {
    clearHeyGenConfig();
    const status = await getHeyGenStatus();
    res.json({
      cleared: true,
      status,
    });
  } catch (err) {
    sendHeyGenRouteError(res, err);
  }
});

heygenRouter.get('/avatars', async (_req, res) => {
  try {
    const data = await listHeyGenAvatars();
    res.json(data);
  } catch (err) {
    sendHeyGenRouteError(res, err);
  }
});

heygenRouter.get('/preflight', async (req, res) => {
  const parsed = preflightQuerySchema.safeParse(req.query ?? {});
  if (!parsed.success) {
    res.status(400).json({
      error:
        parsed.error.issues[0]?.message || 'Invalid HeyGen preflight query',
      details: parsed.error.flatten(),
    });
    return;
  }

  try {
    const clipDurations = parsed.data.clipDurations
      ? parsed.data.clipDurations
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n > 0)
      : undefined;
    const preflight = await getHeyGenPreflight({
      durationSec: parsed.data.durationSec,
      clipDurations: clipDurations && clipDurations.length > 0 ? clipDurations : undefined,
      model: parsed.data.model,
      resolution: parsed.data.resolution,
    });
    res.json(preflight);
  } catch (err) {
    sendHeyGenRouteError(res, err);
  }
});
