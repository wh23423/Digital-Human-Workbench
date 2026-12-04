import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import {
  type AssetKind,
  type DraftRecord,
  type JobRecord,
  type Timeline,
  type TimelineCaption,
  validateTimelineWithAssets,
} from '@dh/shared';
import { config } from '../config.js';
import { PublicApiError, toPublicError } from '../public-error.js';
import { db } from '../db.js';
import { generateDraftTimeline } from '../providers/agent.js';
import {
  configureAvatarProfile,
  createAvatarProfile,
  findAvatarProfileByPrimaryAsset,
  getAvatarProfile,
  getDefaultAvatarProfile,
  listAvatarProfiles,
  updateAvatarProfile,
  updateAvatarProfileHeyGenAssetId,
} from '../providers/avatar-profiles.js';
import { getOrCreateAvatarClip } from '../providers/avatar.js';
import { getBreezeCloudConfig } from '../providers/breeze-cloud.js';
import {
  getBreezeStatus,
  startBreezeServer,
  stopBreezeServer,
  unloadBreezeVram,
} from '../providers/breeze-manager.js';
import { buildCaptionsFromText, generateNarrationAudio, type PacePreset } from '../providers/tts.js';
import { isWorkerOnline } from '../routes/internal.js';
import {
  getProjectAssetsMap,
  insertDraftRevision,
  mapAssetRow,
  mapDraftRow,
  mapJobRow,
  resolveTimelineAssetUrls,
  submitRenderForDraft,
} from '../routes/workbench.js';
import { createDownloadUrl, resolveStoragePath } from '../storage.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolCallRecord {
  id: string;
  tool: string;
  ok: boolean;
  durationMs: number;
  timestamp: string;
  argsSummary?: string;
  resultSummary?: string;
  error?: string;
}

export interface McpActiveCall {
  id: string;
  tool: string;
  argsSummary: string;
  startedAt: string;
  elapsedMs: number;
}

export interface McpStatsSnapshot {
  protocolVersion: string;
  serverName: string;
  serverVersion: string;
  endpointUrl: string;
  toolCount: number;
  totalCalls: number;
  successCalls: number;
  failedCalls: number;
  successRate: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  activeCalls: McpActiveCall[];
  recentCalls: McpToolCallRecord[];
}

export interface AgentStepTrace {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  durationMs: number;
  summary: string;
  data?: unknown;
  error?: string;
}

export interface AgentRunResult {
  ok: boolean;
  engine: string;
  prompt: string;
  projectId: string;
  summary: string;
  totalDurationMs: number;
  steps: AgentStepTrace[];
  artifacts: {
    narrationAssetId?: string;
    audioUrl?: string;
    captions?: TimelineCaption[];
    draft?: DraftRecord;
    timeline?: Timeline;
    assetUrls?: Record<string, { url: string; mimeType: string; kind: string }>;
    renderJob?: JobRecord;
  };
  mcpStats: McpStatsSnapshot;
}

const MCP_PROTOCOL_VERSION = '2025-03-26';
const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;
const MCP_SERVER_NAME = 'digital-human-workbench-mcp';
const MCP_SERVER_VERSION = '1.0.5';
const MCP_SESSION_TTL_MS = 30 * 60 * 1000;
const MCP_MAX_SESSIONS = 100;
const MCP_MAX_SSE_CLIENTS = 20;
const activeMcpSessions = new Map<string, number>();
let activeMcpSseClients = 0;

function pruneMcpSessions(now = Date.now()): void {
  for (const [sid, ts] of activeMcpSessions.entries()) {
    if (now - ts > MCP_SESSION_TTL_MS) {
      activeMcpSessions.delete(sid);
    }
  }
  if (activeMcpSessions.size > MCP_MAX_SESSIONS) {
    const sorted = [...activeMcpSessions.entries()].sort((a, b) => a[1] - b[1]);
    const toRemove = sorted.length - MCP_MAX_SESSIONS;
    for (let i = 0; i < toRemove; i++) {
      activeMcpSessions.delete(sorted[i][0]);
    }
  }
}

const callHistory: McpToolCallRecord[] = [];
const activeCallMap = new Map<
  string,
  { id: string; tool: string; argsSummary: string; startedAt: string; startedPerf: number }
>();
const MAX_HISTORY = 120;

function formatArgsSummary(args: Record<string, unknown>): string {
  const entries = Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (entries.length === 0) return '(无参数)';
  return entries
    .slice(0, 4)
    .map(([k, v]) => {
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      return `${k}=${s.length > 36 ? `${s.slice(0, 36)}…` : s}`;
    })
    .join(', ');
}

function recordMcpCall(
  tool: string,
  ok: boolean,
  durationMs: number,
  argsSummary?: string,
  resultSummary?: string,
  error?: string,
): void {
  callHistory.push({
    id: `call_${crypto.randomUUID().slice(0, 8)}`,
    tool,
    ok,
    durationMs: Math.max(0, Math.round(durationMs)),
    timestamp: new Date().toISOString(),
    ...(argsSummary ? { argsSummary } : {}),
    ...(resultSummary ? { resultSummary } : {}),
    ...(error ? { error } : {}),
  });
  if (callHistory.length > MAX_HISTORY) {
    callHistory.splice(0, callHistory.length - MAX_HISTORY);
  }
}

export function getMcpStats(): McpStatsSnapshot {
  const totalCalls = callHistory.length;
  const successCalls = callHistory.filter((c) => c.ok).length;
  const failedCalls = totalCalls - successCalls;
  const durations = callHistory.map((c) => c.durationMs).sort((a, b) => a - b);
  const avgLatencyMs =
    totalCalls > 0
      ? Math.round(durations.reduce((acc, v) => acc + v, 0) / totalCalls)
      : 0;
  const p95LatencyMs =
    totalCalls > 0
      ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]
      : 0;

  const nowPerf = performance.now();
  const activeCalls: McpActiveCall[] = Array.from(activeCallMap.values()).map((c) => ({
    id: c.id,
    tool: c.tool,
    argsSummary: c.argsSummary,
    startedAt: c.startedAt,
    elapsedMs: Math.max(0, Math.round(nowPerf - c.startedPerf)),
  }));

  return {
    protocolVersion: MCP_PROTOCOL_VERSION,
    serverName: MCP_SERVER_NAME,
    serverVersion: MCP_SERVER_VERSION,
    endpointUrl: `${config.publicApiBase}/mcp`,
    toolCount: MCP_TOOLS.length,
    totalCalls,
    successCalls,
    failedCalls,
    successRate: totalCalls > 0 ? Math.round((successCalls / totalCalls) * 1000) / 10 : 100,
    avgLatencyMs,
    p95LatencyMs,
    activeCalls,
    recentCalls: callHistory.slice(-30).reverse(),
  };
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'workbench_get_status',
    description:
      '获取数字人工作台实时状态，包括渲染引擎在线状态、Breeze TTS 2 GPU 显存占用与模型加载状态、项目与素材统计。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选项目 ID，默认 proj_default' },
      },
    },
  },
  {
    name: 'workbench_list_projects',
    description: '列出工作台中的所有数字人视频项目。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'workbench_list_assets',
    description: '列出指定项目的素材库，支持按素材类型过滤（portrait/broll/image/narration/audio/music/avatar）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID，默认 proj_default' },
        kind: {
          type: 'string',
          enum: ['portrait', 'broll', 'image', 'narration', 'audio', 'music', 'avatar'],
          description: '可选素材类型过滤',
        },
        limit: { type: 'number', description: '返回条数上限，默认 20' },
      },
    },
  },
  {
    name: 'workbench_synthesize_narration',
    description:
      '合成数字人旁白音频，默认使用 Breeze TTS 2 云端 API（breeze-api，免独显）；也可指定本机 GPU（breeze-local）或 Edge-TTS。支持多段声学锚定与[停顿]标签，自动入库并返回素材 ID、播放地址与时间轴字幕。',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        projectId: { type: 'string', description: '项目 ID，默认 proj_default' },
        text: { type: 'string', description: '口播文案，支持 [笑]/[叹气]/[停顿0.5s]/[停顿1.0s] 标签' },
        engine: {
          type: 'string',
          enum: ['breeze-api', 'breeze-local', 'edge-tts', 'windows-sapi'],
          description: 'TTS 引擎，默认 breeze-api（Breeze 云端 API，免独显）；部署本地模型后可选 breeze-local',
        },
        cloudVoiceId: {
          type: 'string',
          description: '当 engine=breeze-api 时使用的云端音色 voice_id',
        },
        cloudModelId: {
          type: 'string',
          enum: ['breeze-tts-2', 'breeze-tts-2-multilingual'],
          description: '当 engine=breeze-api 时使用的云端模型',
        },
        mode: {
          type: 'string',
          enum: ['design', 'clone', 'direction'],
          description: '合成模式，默认 design',
        },
        instruction: { type: 'string', description: '音色与情绪风格描述' },
        refAudioAssetId: { type: 'string', description: 'clone/direction 模式下的参考音频素材 ID' },
        refText: { type: 'string', description: '参考音频对应的逐字稿' },
        avatarProfileId: { type: 'string', description: '可选数字人形象档案 ID，自动绑定该形象的参考人声与文本' },
        speed: { type: 'number', description: '倍速 (0.75-1.5)，默认 1.0' },
        pacePreset: {
          type: 'string',
          enum: ['very-slow', 'slow', 'normal', 'fast', 'very-fast'],
        },
        paragraphPauseMs: { type: 'number', description: '换行段间停顿毫秒数，默认 250' },
        normalizeLoudness: { type: 'boolean', description: '是否启用 -16 LUFS 响度均衡' },
        seed: { type: 'number', description: '随机种子，默认 42' },
      },
    },
  },
  {
    name: 'workbench_generate_draft',
    description:
      '基于旁白素材与项目中的人物底图/B-roll/背景配乐自动生成 1080x1920 30fps Remotion 剪辑草稿时间轴。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID，默认 proj_default' },
        narrationAssetId: { type: 'string', description: '旁白素材 ID，不传则自动使用最新旁白' },
        portraitAssetId: { type: 'string', description: '人物形象素材 ID，不传则自动选取' },
        musicAssetId: { type: 'string', description: '背景音乐素材 ID，不传则自动选取' },
      },
    },
  },
  {
    name: 'workbench_generate_avatar_clips',
    description: '为指定草稿版本中的数字人口播段落生成口播视频片段（支持缓存复用）并返回更新后的草稿版本。',
    inputSchema: {
      type: 'object',
      required: ['revision'],
      properties: {
        projectId: { type: 'string', description: '项目 ID，默认 proj_default' },
        revision: { type: 'number', description: '草稿版本号' },
      },
    },
  },
  {
    name: 'workbench_submit_render',
    description: '向本机 Remotion 渲染引擎提交 1080P 竖屏 MP4 成片导出任务。',
    inputSchema: {
      type: 'object',
      required: ['draftRevision'],
      properties: {
        projectId: { type: 'string', description: '项目 ID，默认 proj_default' },
        draftRevision: { type: 'number', description: '要导出的草稿版本号' },
      },
    },
  },
  {
    name: 'workbench_get_job_status',
    description: '查询指定任务（配音/草稿/渲染）的执行状态、进度与成片下载地址。',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: '任务 ID' },
      },
    },
  },
  {
    name: 'workbench_breeze_control',
    description: '控制本机 Breeze TTS 2 GPU 推理服务（查看状态、预热加载显存、释放显存或停止服务）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'start', 'unload', 'stop'],
          description: 'status 查看状态，start 启动并加载模型，unload 释放显存，stop 停止服务',
        },
      },
    },
  },
  {
    name: 'workbench_list_avatar_profiles',
    description: '列出本地已存档的数字人形象档案（含主形象照、造型图、参考人声、HeyGen同步状态与本地存档路径）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID，默认 proj_default' },
      },
    },
  },
  {
    name: 'workbench_create_avatar_profile',
    description: '根据已上传的形象照/造型图/参考人声创建本地数字人形象档案，并默认自动触发 Agent 配置（本地归档 + 规格体检 + HeyGen v3 同步 + 设为项目默认形象）。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 ID，默认 proj_default' },
        name: { type: 'string', description: '形象名称，如 Han 主播' },
        description: { type: 'string', description: '形象备注（可选）' },
        primaryImageAssetId: { type: 'string', description: '主形象照 Asset ID（必填，image/*）' },
        lookAssetIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选的多造型参考图 Asset ID 列表',
        },
        voiceAssetId: { type: 'string', description: '可选的参考人声 Asset ID' },
        voiceRefText: { type: 'string', description: '可选的参考人声逐字稿（用于 Breeze 声音克隆）' },
        defaultModel: {
          type: 'string',
          enum: ['heygen-avatar-6-turbo', 'heygen-avatar-6'],
          description: '默认 HeyGen 模型',
        },
        defaultResolution: {
          type: 'string',
          enum: ['1080p', '2k'],
          description: '默认输出分辨率',
        },
        motionPrompt: { type: 'string', description: '动作与表情风格提示词' },
        autoConfigure: { type: 'boolean', description: '是否自动执行 Agent 配置，默认 true' },
        setAsDefault: { type: 'boolean', description: '是否设为项目默认形象，默认 true' },
      },
      required: ['name', 'primaryImageAssetId'],
    },
  },
  {
    name: 'workbench_configure_avatar_profile',
    description: '对已存档的数字人形象重新执行 Agent 自动配置（本地归档核验、HeyGen 规格体检、云端同步与项目默认绑定）。',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: '形象档案 ID（如 avp_xxx）' },
        setAsDefault: { type: 'boolean', description: '是否设为项目默认形象，默认 true' },
      },
      required: ['profileId'],
    },
  },
  {
    name: 'workbench_update_avatar_profile',
    description: '编辑已存档数字人形象的设置：添加/替换 Breeze 克隆参考语音与参考文本、增删辅助形象参考图、更新动作提示词或默认模型。',
    inputSchema: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: '形象档案 ID（如 avp_xxx）' },
        name: { type: 'string', description: '新名称' },
        description: { type: 'string', description: '备注' },
        lookAssetIds: {
          type: 'array',
          items: { type: 'string' },
          description: '辅助形象参考图 Asset ID 列表',
        },
        voiceAssetId: { type: 'string', description: 'Breeze 声音克隆参考音频 Asset ID（传空字符串清除）' },
        voiceRefText: { type: 'string', description: '参考语音对应的文本内容（提升 Breeze 声音克隆准确度）' },
        motionPrompt: { type: 'string', description: '动作与表情风格提示词' },
        defaultModel: { type: 'string', enum: ['heygen-avatar-6-turbo', 'heygen-avatar-6'] },
        defaultResolution: { type: 'string', enum: ['1080p', '2k'] },
        reconfigure: { type: 'boolean', description: '是否同时重新执行 HeyGen 云端同步' },
      },
      required: ['profileId'],
    },
  },
];

export const MCP_RESOURCES = [
  {
    uri: 'workbench://status',
    name: 'Workbench Runtime Status',
    description: 'Real-time workbench health, worker status, and Breeze GPU telemetry',
    mimeType: 'application/json',
  },
  {
    uri: 'workbench://projects',
    name: 'Workbench Projects',
    description: 'List of all projects in the local SQLite database',
    mimeType: 'application/json',
  },
  {
    uri: 'workbench://breeze/status',
    name: 'Breeze TTS 2 GPU Status',
    description: 'CUDA runtime, model load status, and VRAM allocation',
    mimeType: 'application/json',
  },
];

export async function callMcpTool(
  toolName: string,
  rawArgs: Record<string, unknown> = {},
): Promise<{
  ok: boolean;
  durationMs: number;
  result?: unknown;
  error?: string;
  errorCode?: string;
}> {
  const t0 = performance.now();
  const explicitProjectId =
    rawArgs.projectId !== undefined && rawArgs.projectId !== null
      ? String(rawArgs.projectId).trim()
      : '';
  const projectId = explicitProjectId || 'proj_default';
  const activeId = `act_${crypto.randomUUID().slice(0, 8)}`;
  const argsSummary = formatArgsSummary(rawArgs);
  activeCallMap.set(activeId, {
    id: activeId,
    tool: toolName,
    argsSummary,
    startedAt: new Date().toISOString(),
    startedPerf: t0,
  });

  try {
    const toolsRequiringProject = new Set([
      'workbench_list_assets',
      'workbench_synthesize_narration',
      'workbench_generate_draft',
      'workbench_generate_avatar_clips',
      'workbench_submit_render',
      'workbench_list_avatar_profiles',
      'workbench_create_avatar_profile',
    ]);
    if (toolsRequiringProject.has(toolName) && !explicitProjectId) {
      throw new Error('缺少 projectId，请明确指定要操作的项目');
    }
    if (explicitProjectId && toolName !== 'workbench_list_projects') {
      const exists = db.prepare('SELECT id FROM projects WHERE id = ?').get(explicitProjectId);
      if (!exists) {
        throw new Error(`Project not found: ${explicitProjectId}`);
      }
    }
    let result: unknown;

    switch (toolName) {
      case 'workbench_get_status': {
        const breeze = await getBreezeStatus();
        const breezeCloudConfig = getBreezeCloudConfig();
        const projectsCount = (
          db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number }
        ).c;
        const assetRows = db
          .prepare('SELECT kind, COUNT(*) as c FROM assets WHERE project_id = ? GROUP BY kind')
          .all(projectId) as Array<{ kind: string; c: number }>;
        const assetSummary: Record<string, number> = {};
        let totalAssets = 0;
        for (const row of assetRows) {
          assetSummary[row.kind] = row.c;
          totalAssets += row.c;
        }
        const latestDraft = db
          .prepare(
            'SELECT id, revision, status, created_at FROM drafts WHERE project_id = ? ORDER BY revision DESC LIMIT 1',
          )
          .get(projectId) as Record<string, unknown> | undefined;

        result = {
          ok: true,
          projectId,
          workerOnline: isWorkerOnline(),
          defaultTtsEngine: 'breeze-api',
          breezeCloud: {
            configured: breezeCloudConfig.configured,
            source: breezeCloudConfig.source,
            baseUrl: breezeCloudConfig.baseUrl,
            defaultModel: breezeCloudConfig.defaultModel,
            defaultVoiceId: breezeCloudConfig.defaultVoiceId,
          },
          breeze,
          projectsCount,
          totalAssets,
          assetSummary,
          latestDraft: latestDraft
            ? {
                id: String(latestDraft.id),
                revision: Number(latestDraft.revision),
                status: String(latestDraft.status),
                createdAt: String(latestDraft.created_at),
              }
            : null,
        };
        break;
      }

      case 'workbench_list_projects': {
        const rows = db
          .prepare('SELECT id, name, created_at FROM projects ORDER BY created_at DESC')
          .all() as Record<string, unknown>[];
        result = {
          projects: rows.map((r) => ({
            id: String(r.id),
            name: String(r.name),
            createdAt: String(r.created_at),
          })),
        };
        break;
      }

      case 'workbench_list_assets': {
        if (rawArgs.projectId) {
          const exists = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
          if (!exists) {
            throw new Error(`Project not found: ${projectId}`);
          }
        }
        const kind = rawArgs.kind ? String(rawArgs.kind) : null;
        const limit = parseListLimit(rawArgs.limit);
        const rows = (
          kind
            ? db
                .prepare(
                  'SELECT * FROM assets WHERE project_id = ? AND kind = ? ORDER BY created_at DESC LIMIT ?',
                )
                .all(projectId, kind, limit)
            : db
                .prepare(
                  'SELECT * FROM assets WHERE project_id = ? ORDER BY created_at DESC LIMIT ?',
                )
                .all(projectId, limit)
        ) as Record<string, unknown>[];

        const assets = rows.map((r) => {
          const mapped = mapAssetRow(r);
          return {
            id: mapped.id,
            kind: mapped.kind,
            name: mapped.name,
            mimeType: mapped.mimeType,
            durationMs: mapped.durationMs,
            width: mapped.width,
            height: mapped.height,
            sizeBytes: mapped.sizeBytes,
            status: mapped.status,
            createdAt: mapped.createdAt,
            previewUrl:
              mapped.status === 'ready' ? createDownloadUrl(mapped.storageKey, 3600) : null,
          };
        });
        result = { projectId, count: assets.length, assets };
        break;
      }

      case 'workbench_synthesize_narration': {
        const text = String(rawArgs.text || '').trim();
        if (!text) {
          throw new Error('text is required for workbench_synthesize_narration');
        }
        const engine =
          (rawArgs.engine as
            | 'breeze-local'
            | 'breeze-api'
            | 'edge-tts'
            | 'windows-sapi'
            | undefined) || 'breeze-api';
        const cloudVoiceId = rawArgs.cloudVoiceId ? String(rawArgs.cloudVoiceId) : undefined;
        const cloudModelId = rawArgs.cloudModelId as
          | 'breeze-tts-2'
          | 'breeze-tts-2-multilingual'
          | undefined;
        let mode = (rawArgs.mode as 'design' | 'clone' | 'direction') || 'design';
        const instruction = rawArgs.instruction
          ? String(rawArgs.instruction)
          : engine === 'breeze-api'
            ? undefined
            : '一位温柔自信的年轻女性，声音清晰，语气亲切，表达轻快而富有感染力。';

        // Support automatic Breeze TTS 2 voice cloning from an Avatar Profile
        const targetProfile = rawArgs.avatarProfileId
          ? getAvatarProfile(String(rawArgs.avatarProfileId))
          : !rawArgs.refAudioAssetId && (mode === 'clone' || !rawArgs.mode)
            ? getDefaultAvatarProfile(projectId)
            : null;

        let effectiveRefAssetId = rawArgs.refAudioAssetId
          ? String(rawArgs.refAudioAssetId)
          : undefined;
        let effectiveRefText = rawArgs.refText ? String(rawArgs.refText) : undefined;

        if (!effectiveRefAssetId && targetProfile?.voiceAssetId) {
          effectiveRefAssetId = targetProfile.voiceAssetId;
          if (!effectiveRefText && targetProfile.voiceRefText) {
            effectiveRefText = targetProfile.voiceRefText;
          }
          if (!rawArgs.mode || rawArgs.avatarProfileId) {
            mode = 'clone';
          }
        }

        let refAudioPath: string | undefined;
        if (effectiveRefAssetId) {
          const refRow = db
            .prepare('SELECT * FROM assets WHERE id = ? AND project_id = ?')
            .get(effectiveRefAssetId, projectId) as Record<string, unknown> | undefined;
          if (!refRow) {
            throw new Error(`Reference audio asset not found: ${effectiveRefAssetId}`);
          }
          refAudioPath = resolveStoragePath(mapAssetRow(refRow).storageKey);
        }

        const synth = await generateNarrationAudio({
          projectId,
          text,
          engine,
          cloudVoiceId,
          cloudModelId,
          mode,
          instruction,
          refAudioPath,
          refText: effectiveRefText,
          speed: rawArgs.speed !== undefined ? Number(rawArgs.speed) : 1.0,
          pacePreset: rawArgs.pacePreset as PacePreset | undefined,
          paragraphPauseMs:
            rawArgs.paragraphPauseMs !== undefined ? Number(rawArgs.paragraphPauseMs) : 250,
          normalizeLoudness: Boolean(rawArgs.normalizeLoudness),
          seed: rawArgs.seed !== undefined ? Number(rawArgs.seed) : 42,
        });

        const now = new Date().toISOString();
        const narrationAssetId = `ast_${crypto.randomUUID().slice(0, 12)}`;
        const jobId = `job_${crypto.randomUUID().slice(0, 12)}`;

        db.prepare(
          `INSERT INTO assets (
            id, project_id, kind, name, mime_type, storage_key, sha256,
            size_bytes, duration_ms, status, created_at
          ) VALUES (?, ?, 'narration', ?, 'audio/wav', ?, ?, ?, ?, 'ready', ?)`,
        ).run(
          narrationAssetId,
          projectId,
          `Agent旁白_${narrationAssetId.slice(-4)}.wav`,
          synth.storageKey,
          synth.probe.sha256,
          synth.probe.sizeBytes,
          synth.probe.durationMs ?? 5000,
          now,
        );

        const audioUrl = createDownloadUrl(synth.storageKey, 3600);
        const resultObj = {
          jobId,
          narrationAssetId,
          provider: synth.provider,
          inferenceMs: synth.inferenceMs,
          durationMs: synth.probe.durationMs ?? 5000,
          audioUrl,
          captions: synth.captions,
        };

        db.prepare(
          `INSERT INTO jobs (
            id, project_id, type, status, stage, progress, result_json, created_at, updated_at
          ) VALUES (?, ?, 'narration', 'succeeded', 'completed', 1, ?, ?, ?)`,
        ).run(jobId, projectId, JSON.stringify(resultObj), now, now);

        result = resultObj;
        break;
      }

      case 'workbench_generate_draft': {
        const assetsById = getProjectAssetsMap(projectId);
        const allAssets = Array.from(assetsById.values()).sort((a, b) =>
          b.createdAt.localeCompare(a.createdAt),
        );

        const requestedNarrationId = rawArgs.narrationAssetId
          ? String(rawArgs.narrationAssetId)
          : undefined;
        const narrationAsset = requestedNarrationId
          ? assetsById.get(requestedNarrationId)
          : allAssets.find((a) => (a.kind === 'narration' || a.kind === 'audio') && a.status === 'ready');

        if (!narrationAsset || narrationAsset.status !== 'ready') {
          throw new Error('No ready narration asset available. Synthesize narration first.');
        }

        const defaultProfile = getDefaultAvatarProfile(projectId);
        const requestedPortraitId = rawArgs.portraitAssetId
          ? String(rawArgs.portraitAssetId)
          : defaultProfile?.primaryImageAssetId;
        const portraitAsset = requestedPortraitId
          ? assetsById.get(requestedPortraitId)
          : allAssets.find((a) => (a.kind === 'portrait' || a.kind === 'avatar') && a.status === 'ready') ||
            allAssets.find((a) => a.kind === 'image' && a.status === 'ready');

        if (!portraitAsset || portraitAsset.status !== 'ready') {
          throw new Error('No ready portrait asset available in project.');
        }

        const brollAssets = allAssets
          .filter((a) => (a.kind === 'broll' || a.kind === 'image') && a.status === 'ready')
          .slice(0, 3);

        const requestedMusicId = rawArgs.musicAssetId ? String(rawArgs.musicAssetId) : undefined;
        const musicAsset = requestedMusicId
          ? assetsById.get(requestedMusicId)
          : allAssets.find((a) => a.kind === 'music' && a.status === 'ready');

        // Try to recover captions from latest narration job matching this asset
        let captions: TimelineCaption[] | undefined;
        const narJobRow = db
          .prepare(
            "SELECT result_json FROM jobs WHERE project_id = ? AND type = 'narration' ORDER BY created_at DESC LIMIT 15",
          )
          .all(projectId) as Array<{ result_json?: string }>;
        for (const r of narJobRow) {
          if (!r.result_json) continue;
          try {
            const parsed = JSON.parse(r.result_json) as {
              narrationAssetId?: string;
              captions?: TimelineCaption[];
            };
            if (parsed.narrationAssetId === narrationAsset.id && parsed.captions?.length) {
              captions = parsed.captions;
              break;
            }
          } catch {
            // ignore
          }
        }
        if (!captions) {
          captions = buildCaptionsFromText(
            '数字人工作台智能剪辑草稿，已自动对齐语音与画面。',
            narrationAsset.durationMs ?? 10000,
            30,
          );
        }

        const { timeline, engine } = await generateDraftTimeline({
          narrationAsset,
          portraitAsset,
          brollAssets,
          musicAsset,
          captions,
          assetsById,
        });

        const validation = validateTimelineWithAssets(timeline, assetsById);
        if (!validation.ok || !validation.timeline) {
          throw new Error(`Draft validation failed: ${validation.errors.join('; ')}`);
        }

        const jobId = `job_${crypto.randomUUID().slice(0, 12)}`;
        const { draftId } = insertDraftRevision({
          projectId,
          timeline: validation.timeline,
          narrationAssetId: narrationAsset.id,
          status: 'ready',
          job: {
            id: jobId,
            type: 'draft',
            resultJson: JSON.stringify({ engine }),
          },
        });

        const draftRow = db
          .prepare('SELECT * FROM drafts WHERE id = ?')
          .get(draftId) as Record<string, unknown>;
        const draft = mapDraftRow(draftRow);
        const assetUrls = resolveTimelineAssetUrls(validation.timeline, assetsById);

        result = {
          jobId,
          engine,
          draft,
          timeline: validation.timeline,
          assetUrls,
        };
        break;
      }

      case 'workbench_generate_avatar_clips': {
        const revision = Number(rawArgs.revision);
        if (!Number.isFinite(revision) || revision <= 0) {
          throw new Error('Valid draft revision number is required');
        }
        const draftRow = db
          .prepare('SELECT * FROM drafts WHERE project_id = ? AND revision = ?')
          .get(projectId, revision) as Record<string, unknown> | undefined;
        if (!draftRow) {
          throw new Error(`Draft revision ${revision} not found`);
        }

        const timeline = JSON.parse(String(draftRow.timeline_json)) as Timeline;
        const assetsById = getProjectAssetsMap(projectId);
        const narrationAsset = assetsById.get(timeline.narration.assetId);
        if (!narrationAsset) {
          throw new Error('Narration asset not found for draft');
        }

        const defaultProfile = getDefaultAvatarProfile(projectId);
        const fallbackPortrait =
          (defaultProfile ? assetsById.get(defaultProfile.primaryImageAssetId) : undefined) ||
          Array.from(assetsById.values()).find((a) => a.kind === 'portrait' && a.status === 'ready');

        const updatedClips = [...timeline.clips];
        const generatedClips: Array<{
          clipIndex: number;
          assetId: string;
          cached: boolean;
          provider: string;
          fallback: boolean;
          fallbackReason: string | null;
          fallbackCode: string | null;
        }> = [];
        let channelUsed: string | undefined;
        let fallback = false;
        let fallbackReason: string | null = null;
        let fallbackCode: string | null = null;

        for (let i = 0; i < updatedClips.length; i++) {
          const clip = updatedClips[i];
          if (clip.kind !== 'avatar') continue;
          const currentAsset = assetsById.get(clip.assetId);
          const portraitAsset =
            currentAsset && currentAsset.kind === 'portrait'
              ? currentAsset
              : fallbackPortrait || currentAsset;
          if (!portraitAsset) {
            throw new Error(`No portrait asset available for avatar clip ${i}`);
          }
          const matchedProfile = findAvatarProfileByPrimaryAsset(projectId, portraitAsset.id);
          const res = await getOrCreateAvatarClip({
            projectId,
            portraitAsset,
            narrationAsset,
            startFrame: clip.startFrame,
            endFrame: clip.endFrame,
            fps: timeline.canvas.fps,
            model: defaultProfile?.defaultModel,
            resolution: defaultProfile?.defaultResolution,
            performancePrompt: defaultProfile?.motionPrompt || undefined,
            heygenAssetId: matchedProfile?.heygenAssetId ?? null,
            onHeyGenAssetIdResolved: matchedProfile
              ? (resolvedId) => updateAvatarProfileHeyGenAssetId(matchedProfile.id, resolvedId)
              : undefined,
          });
          channelUsed = res.channelUsed;
          if (res.fallback || res.degraded) {
            fallback = true;
            fallbackReason = res.fallbackReason ?? res.degradedReason ?? fallbackReason;
            fallbackCode = res.fallbackCode ?? fallbackCode;
          }
          updatedClips[i] = { ...clip, assetId: res.assetId, sourceStartFrame: 0, muted: true };
          const clipAssetRow = db
            .prepare('SELECT * FROM assets WHERE id = ?')
            .get(res.assetId) as Record<string, unknown> | undefined;
          if (clipAssetRow) {
            assetsById.set(res.assetId, mapAssetRow(clipAssetRow));
          }
          generatedClips.push({
            clipIndex: i,
            assetId: res.assetId,
            cached: res.cached,
            provider: res.provider,
            fallback: Boolean(res.fallback || res.degraded),
            fallbackReason: res.fallbackReason ?? res.degradedReason ?? null,
            fallbackCode: res.fallbackCode ?? null,
          });
        }

        const nextTimeline: Timeline = { ...timeline, clips: updatedClips };
        const validation = validateTimelineWithAssets(nextTimeline, assetsById);
        if (!validation.ok || !validation.timeline) {
          throw new Error(`Timeline validation failed after avatar generation: ${validation.errors.join('; ')}`);
        }

        const jobId = `job_${crypto.randomUUID().slice(0, 12)}`;
        const { draftId: nextDraftId } = insertDraftRevision({
          projectId,
          timeline: validation.timeline,
          narrationAssetId: validation.timeline.narration.assetId,
          status: 'ready',
          job: {
            id: jobId,
            type: 'avatar_clips',
            resultJson: JSON.stringify({ generatedClips, channelUsed }),
          },
        });

        const nextDraftRow = db
          .prepare('SELECT * FROM drafts WHERE id = ?')
          .get(nextDraftId) as Record<string, unknown>;
        const draft = mapDraftRow(nextDraftRow);
        const assetUrls = resolveTimelineAssetUrls(validation.timeline, assetsById);

        result = {
          jobId,
          channelUsed,
          fallback,
          fallbackReason,
          fallbackCode,
          draft,
          timeline: validation.timeline,
          assetUrls,
          generatedClips,
        };
        break;
      }

      case 'workbench_submit_render': {
        const draftRevision = Number(rawArgs.draftRevision);
        const submitted = submitRenderForDraft({
          projectId,
          draftRevision,
          idempotencyKey: `mcp-${projectId}-rev-${draftRevision}-${Date.now()}`,
        });
        result = {
          jobId: submitted.jobId,
          workerOnline: isWorkerOnline(),
          job: submitted.job,
        };
        break;
      }

      case 'workbench_get_job_status': {
        const jobId = String(rawArgs.jobId || '').trim();
        if (!jobId) throw new Error('jobId is required');
        const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as
          | Record<string, unknown>
          | undefined;
        if (!row) throw new Error(`Job not found: ${jobId}`);
        const job = mapJobRow(row);
        const parsedResult = job.resultJson
          ? (JSON.parse(job.resultJson) as Record<string, unknown>)
          : null;
        let downloadUrl: string | null = null;
        if (parsedResult?.outputKey) {
          downloadUrl = createDownloadUrl(String(parsedResult.outputKey), 3600);
        }
        result = { job, result: parsedResult, downloadUrl };
        break;
      }

      case 'workbench_breeze_control': {
        const action = String(rawArgs.action || 'status');
        if (action === 'start') {
          result = await startBreezeServer(true);
        } else if (action === 'unload') {
          result = await unloadBreezeVram();
        } else if (action === 'stop') {
          result = await stopBreezeServer();
        } else {
          result = await getBreezeStatus();
        }
        break;
      }

      case 'workbench_list_avatar_profiles': {
        const projectId = String(rawArgs.projectId || 'proj_default');
        result = { profiles: listAvatarProfiles(projectId) };
        break;
      }

      case 'workbench_create_avatar_profile': {
        const name = String(rawArgs.name || '').trim();
        const primaryImageAssetId = String(rawArgs.primaryImageAssetId || '').trim();
        if (!name || !primaryImageAssetId) {
          throw new Error('name and primaryImageAssetId are required');
        }
        result = await createAvatarProfile({
          projectId: rawArgs.projectId ? String(rawArgs.projectId) : 'proj_default',
          name,
          description: rawArgs.description ? String(rawArgs.description) : undefined,
          primaryImageAssetId,
          lookAssetIds: Array.isArray(rawArgs.lookAssetIds)
            ? rawArgs.lookAssetIds.map(String)
            : undefined,
          voiceAssetId: rawArgs.voiceAssetId ? String(rawArgs.voiceAssetId) : null,
          voiceRefText: rawArgs.voiceRefText ? String(rawArgs.voiceRefText) : undefined,
          defaultModel:
            rawArgs.defaultModel === 'heygen-avatar-6'
              ? 'heygen-avatar-6'
              : 'heygen-avatar-6-turbo',
          defaultResolution: rawArgs.defaultResolution === '2k' ? '2k' : '1080p',
          motionPrompt: rawArgs.motionPrompt ? String(rawArgs.motionPrompt) : undefined,
          autoConfigure: rawArgs.autoConfigure !== false,
          setAsDefault: rawArgs.setAsDefault !== false,
        });
        break;
      }

      case 'workbench_configure_avatar_profile': {
        const profileId = String(rawArgs.profileId || '').trim();
        if (!profileId) {
          throw new Error('profileId is required');
        }
        result = await configureAvatarProfile(profileId, {
          setAsDefault: rawArgs.setAsDefault !== false,
        });
        break;
      }

      case 'workbench_update_avatar_profile': {
        const profileId = String(rawArgs.profileId || '').trim();
        if (!profileId) {
          throw new Error('profileId is required');
        }
        result = await updateAvatarProfile(profileId, {
          ...(rawArgs.name !== undefined ? { name: String(rawArgs.name) } : {}),
          ...(rawArgs.description !== undefined
            ? { description: String(rawArgs.description) }
            : {}),
          ...(Array.isArray(rawArgs.lookAssetIds)
            ? { lookAssetIds: rawArgs.lookAssetIds.map(String) }
            : {}),
          ...(rawArgs.voiceAssetId !== undefined
            ? { voiceAssetId: rawArgs.voiceAssetId ? String(rawArgs.voiceAssetId) : null }
            : {}),
          ...(rawArgs.voiceRefText !== undefined
            ? { voiceRefText: String(rawArgs.voiceRefText) }
            : {}),
          ...(rawArgs.motionPrompt !== undefined
            ? { motionPrompt: String(rawArgs.motionPrompt) }
            : {}),
          ...(rawArgs.defaultModel !== undefined
            ? {
                defaultModel:
                  rawArgs.defaultModel === 'heygen-avatar-6'
                    ? 'heygen-avatar-6'
                    : 'heygen-avatar-6-turbo',
              }
            : {}),
          ...(rawArgs.defaultResolution !== undefined
            ? {
                defaultResolution:
                  rawArgs.defaultResolution === '2k' ? '2k' : '1080p',
              }
            : {}),
          ...(typeof rawArgs.reconfigure === 'boolean'
            ? { reconfigure: rawArgs.reconfigure }
            : {}),
        });
        break;
      }

      default:
        throw new Error(`Unknown MCP tool: ${toolName}`);
    }

    const durationMs = performance.now() - t0;
    const roundedMs = Math.round(durationMs);
    const resSummary = summarizeToolResult(toolName, { ok: true, durationMs: roundedMs, result });
    recordMcpCall(toolName, true, durationMs, argsSummary, resSummary);
    return { ok: true, durationMs: roundedMs, result };
  } catch (err) {
    const durationMs = performance.now() - t0;
    const pub = toPublicError(err);
    recordMcpCall(toolName, false, durationMs, argsSummary, undefined, pub.error);
    return {
      ok: false,
      durationMs: Math.round(durationMs),
      error: pub.error,
      errorCode: pub.code,
    };
  } finally {
    activeCallMap.delete(activeId);
  }
}

async function readMcpResource(uri: string): Promise<unknown> {
  if (uri === 'workbench://status') {
    const res = await callMcpTool('workbench_get_status', {});
    return res.result;
  }
  if (uri === 'workbench://projects') {
    const res = await callMcpTool('workbench_list_projects', {});
    return res.result;
  }
  if (uri === 'workbench://breeze/status') {
    return getBreezeStatus();
  }
  throw new Error(`Unknown resource URI: ${uri}`);
}

function extractScriptFromPrompt(prompt: string): string {
  // Check for quoted script text first
  const quoteMatch = prompt.match(/[“"「『]([^”"」』]{4,300})[”"」』]/);
  if (quoteMatch?.[1]) {
    return quoteMatch[1].trim();
  }
  const colonMatch = prompt.match(/(?:文案|内容|台词|口播|说)[:：]\s*(.+)$/);
  if (colonMatch?.[1] && colonMatch[1].trim().length >= 4) {
    return colonMatch[1].trim();
  }
  if (prompt.includes('停顿')) {
    return '欢迎使用数字人工作台。[停顿0.8s]现在开始。';
  }
  return '欢迎使用数字人工作台。';
}

function extractStyleInstruction(prompt: string): string {
  if (/男|科技|沉稳|专业/.test(prompt)) {
    return '一位沉稳专业的青年科技男主播，咬字清晰，节奏稳健，富有理性说服力。';
  }
  if (/带货|活力|热情|促销/.test(prompt)) {
    return '一位活力四射、语气上扬的年轻解说员，语速轻快，感染力强。';
  }
  if (/新闻|播报|正式/.test(prompt)) {
    return '一位端庄大气的新闻播音员，字正腔圆，节奏克制稳重。';
  }
  if (/故事|温暖|治愈|温柔/.test(prompt)) {
    return '一位温柔治愈的讲述者，声音细腻舒缓，富有情感温度。';
  }
  return '一位温柔自信的年轻女性，声音清晰，语气亲切，表达轻快而富有感染力。';
}

async function runLlmMcpAgent(
  prompt: string,
  projectId: string,
): Promise<AgentRunResult | null> {
  if (!config.agentApiKey) return null;

  const tStart = performance.now();
  const steps: AgentStepTrace[] = [];
  const artifacts: AgentRunResult['artifacts'] = {};

  const openAiTools = MCP_TOOLS.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));

  const messages: Array<Record<string, unknown>> = [
    {
      role: 'system',
      content: `你是数字人工作台内置的 MCP 智能体（projectId="${projectId}"）。请通过调用提供的 MCP 工具完成用户任务，不要编造未执行的工具结果，完成后用简洁中文总结执行结果与产物。`,
    },
    { role: 'user', content: prompt },
  ];

  for (let turn = 0; turn < 6; turn++) {
    const resp = await fetch(`${config.agentBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.agentApiKey}`,
      },
      body: JSON.stringify({
        model: config.agentModel,
        messages,
        tools: openAiTools,
        tool_choice: 'auto',
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!resp.ok) {
      return null;
    }

    const data = (await resp.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    if (!msg) return null;
    messages.push(msg as Record<string, unknown>);

    const toolCalls = msg.tool_calls;
    if (!toolCalls || toolCalls.length === 0) {
      return {
        ok: true,
        engine: `llm-mcp:${config.agentModel}`,
        prompt,
        projectId,
        summary: msg.content || '已完成所有 MCP 工具调用。',
        totalDurationMs: Math.round(performance.now() - tStart),
        steps,
        artifacts,
        mcpStats: getMcpStats(),
      };
    }

    for (const tc of toolCalls) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      } catch {
        parsedArgs = {};
      }
      if (!parsedArgs.projectId) parsedArgs.projectId = projectId;

      const execRes = await callMcpTool(tc.function.name, parsedArgs);
      collectArtifacts(tc.function.name, execRes.result, artifacts);
      steps.push({
        step: steps.length + 1,
        tool: tc.function.name,
        args: parsedArgs,
        ok: execRes.ok,
        durationMs: execRes.durationMs,
        summary: summarizeToolResult(tc.function.name, execRes),
        data: execRes.result,
        error: execRes.error,
      });

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(execRes.ok ? execRes.result : { error: execRes.error }),
      });
    }
  }

  return {
    ok: true,
    engine: `llm-mcp:${config.agentModel}`,
    prompt,
    projectId,
    summary: `已完成 ${steps.length} 步 MCP 工具调用。`,
    totalDurationMs: Math.round(performance.now() - tStart),
    steps,
    artifacts,
    mcpStats: getMcpStats(),
  };
}

function collectArtifacts(
  toolName: string,
  result: unknown,
  artifacts: AgentRunResult['artifacts'],
): void {
  if (!result || typeof result !== 'object') return;
  const obj = result as Record<string, unknown>;
  if (toolName === 'workbench_synthesize_narration') {
    if (typeof obj.narrationAssetId === 'string') artifacts.narrationAssetId = obj.narrationAssetId;
    if (typeof obj.audioUrl === 'string') artifacts.audioUrl = obj.audioUrl;
    if (Array.isArray(obj.captions)) artifacts.captions = obj.captions as TimelineCaption[];
  } else if (
    toolName === 'workbench_generate_draft' ||
    toolName === 'workbench_generate_avatar_clips'
  ) {
    if (obj.draft) artifacts.draft = obj.draft as DraftRecord;
    if (obj.timeline) artifacts.timeline = obj.timeline as Timeline;
    if (obj.assetUrls) {
      artifacts.assetUrls = obj.assetUrls as Record<
        string,
        { url: string; mimeType: string; kind: string }
      >;
    }
  } else if (toolName === 'workbench_submit_render') {
    if (obj.job) artifacts.renderJob = obj.job as JobRecord;
  }
}

function summarizeToolResult(
  toolName: string,
  execRes: { ok: boolean; durationMs: number; result?: unknown; error?: string },
): string {
  if (!execRes.ok) return `失败：${execRes.error || '未知错误'}`;
  const r = (execRes.result || {}) as Record<string, unknown>;
  switch (toolName) {
    case 'workbench_get_status': {
      const breeze = (r.breeze || {}) as Record<string, unknown>;
      return `渲染引擎${r.workerOnline ? '在线' : '离线'} · Breeze GPU ${breeze.modelLoaded ? `已加载 (${breeze.vramUsedMb ?? 0}MB)` : '待命'} · 素材 ${r.totalAssets ?? 0} 个`;
    }
    case 'workbench_list_projects': {
      const list = (r.projects as unknown[]) || [];
      return `共 ${list.length} 个项目`;
    }
    case 'workbench_list_assets': {
      return `检索到 ${r.count ?? 0} 个素材`;
    }
    case 'workbench_synthesize_narration': {
      const sec = ((Number(r.durationMs || 0)) / 1000).toFixed(2);
      return `合成完成 ${sec}s (${r.provider}) · 素材 ${r.narrationAssetId}`;
    }
    case 'workbench_generate_draft': {
      const d = (r.draft || {}) as Record<string, unknown>;
      return `草稿 Rev.${d.revision ?? '?'} 已生成 (${r.engine})`;
    }
    case 'workbench_generate_avatar_clips': {
      const d = (r.draft || {}) as Record<string, unknown>;
      const clips = (r.generatedClips as unknown[]) || [];
      return `已生成 ${clips.length} 段口播视频 · 升级至 Rev.${d.revision ?? '?'}`;
    }
    case 'workbench_submit_render': {
      return `已提交渲染任务 ${r.jobId}`;
    }
    default:
      return `执行成功 (${execRes.durationMs}ms)`;
  }
}

export async function runWorkbenchAgent(
  prompt: string,
  projectId = 'proj_default',
): Promise<AgentRunResult> {
  const trimmed = prompt.trim();
  if (!trimmed) {
    throw new Error('Agent prompt is required');
  }

  // Try external LLM tool-calling agent first if AGENT_API_KEY is configured
  if (config.agentApiKey) {
    try {
      const llmRes = await runLlmMcpAgent(trimmed, projectId);
      if (llmRes) return llmRes;
    } catch {
      // Fall through to deterministic local MCP orchestrator
    }
  }

  const tStart = performance.now();
  const steps: AgentStepTrace[] = [];
  const artifacts: AgentRunResult['artifacts'] = {};

  const execStep = async (tool: string, args: Record<string, unknown>) => {
    const execRes = await callMcpTool(tool, { projectId, ...args });
    collectArtifacts(tool, execRes.result, artifacts);
    steps.push({
      step: steps.length + 1,
      tool,
      args: { projectId, ...args },
      ok: execRes.ok,
      durationMs: execRes.durationMs,
      summary: summarizeToolResult(tool, execRes),
      data: execRes.result,
      error: execRes.error,
    });
    return execRes;
  };

  const lower = trimmed.toLowerCase();
  const useExistingNarration = /基于最新旁白|用最新旁白|已有旁白|最新旁白/.test(lower);
  const wantsSynth =
    !useExistingNarration &&
    /(?:合成|配音|朗读|tts|narration|voice|(?:生成|制作|来一段).{0,10}(?:语音|旁白|口播))/.test(lower);
  const wantsDraft = /草稿|时间轴|剪辑|编排|draft|timeline/.test(lower);
  const wantsAvatar = /数字人口播|口播视频|对口型|avatar|(?:生成|制作).{0,4}数字人/.test(lower);
  const wantsRender = /导出|渲染|成片|mp4|render|export/.test(lower);
  const wantsAssets = /素材|列表|盘点|资产|asset/.test(lower);
  const wantsBreezeWarmup = /预热|启动.*breeze|加载.*模型/.test(lower);

  // Step 1: Always inspect runtime status first so agent has grounded context
  await execStep('workbench_get_status', {});

  if (wantsBreezeWarmup) {
    await execStep('workbench_breeze_control', { action: 'start' });
  }

  if (wantsAssets || (!wantsSynth && !wantsDraft && !wantsAvatar && !wantsRender)) {
    await execStep('workbench_list_assets', { limit: 12 });
  }

  if (wantsSynth) {
    const scriptText = extractScriptFromPrompt(trimmed);
    const instruction = extractStyleInstruction(trimmed);
    const useEdge = /edge|微软/.test(lower);
    const useLocalBreeze = /本地|本机|gpu|local/.test(lower);
    const speedMatch = trimmed.match(/(\d+(?:\.\d+)?)\s*[xX倍]/);
    const speed = speedMatch ? Math.max(0.75, Math.min(1.5, Number(speedMatch[1]))) : 1.0;

    await execStep('workbench_synthesize_narration', {
      text: scriptText,
      engine: useEdge ? 'edge-tts' : useLocalBreeze ? 'breeze-local' : 'breeze-api',
      mode: 'design',
      instruction,
      speed,
      normalizeLoudness: /响度|均衡|lufs/i.test(trimmed),
    });
  }

  if (wantsDraft || wantsAvatar || wantsRender) {
    await execStep('workbench_generate_draft', {
      ...(artifacts.narrationAssetId ? { narrationAssetId: artifacts.narrationAssetId } : {}),
    });
  }

  if ((wantsAvatar || wantsRender) && artifacts.draft?.revision) {
    await execStep('workbench_generate_avatar_clips', {
      revision: artifacts.draft.revision,
    });
  }

  if (wantsRender && artifacts.draft?.revision) {
    await execStep('workbench_submit_render', {
      draftRevision: artifacts.draft.revision,
    });
  }

  const allOk = steps.every((s) => s.ok);
  const totalDurationMs = Math.round(performance.now() - tStart);
  const summaryLines = steps.map((s) => `${s.step}. [${s.tool}] ${s.summary} (${s.durationMs}ms)`);

  return {
    ok: allOk,
    engine: 'local-mcp-agent',
    prompt: trimmed,
    projectId,
    summary: allOk
      ? `MCP Agent 已完成全部 ${steps.length} 步操作（总耗时 ${totalDurationMs}ms）：\n${summaryLines.join('\n')}`
      : `MCP Agent 执行了 ${steps.length} 步，其中部分步骤出错：\n${summaryLines.join('\n')}`,
    totalDurationMs,
    steps,
    artifacts,
    mcpStats: getMcpStats(),
  };
}

// Express Router for MCP Streamable HTTP (JSON-RPC 2.0) at /mcp
// Compatible with OpenAI Codex (rmcp Streamable HTTP), Antigravity, Claude, and Cursor.
export const mcpRouter: express.Router = express.Router();

function resolveNegotiatedProtocolVersion(clientVersionRaw: unknown): string {
  const clientVersion =
    typeof clientVersionRaw === 'string' && clientVersionRaw.trim()
      ? clientVersionRaw.trim()
      : MCP_PROTOCOL_VERSION;
  return (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(clientVersion)
    ? clientVersion
    : MCP_PROTOCOL_VERSION;
}

interface JsonRpcRequestBody {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcDispatchOutcome {
  isNotification: boolean;
  response?: Record<string, unknown>;
  newSessionId?: string;
}

async function handleSingleJsonRpcRequest(
  body: JsonRpcRequestBody,
): Promise<JsonRpcDispatchOutcome> {
  if (!body || typeof body !== 'object' || body.jsonrpc !== '2.0') {
    return {
      isNotification: false,
      response: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      },
    };
  }

  // Client responses or notifications without `method` or without `id`
  const hasId = Object.prototype.hasOwnProperty.call(body, 'id') && body.id !== undefined;
  const method = typeof body.method === 'string' ? body.method : '';

  if (!method) {
    if (!hasId) {
      return { isNotification: true };
    }
    return {
      isNotification: false,
      response: {
        jsonrpc: '2.0',
        id: body.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request: missing method' },
      },
    };
  }

  if (method === 'notifications/initialized' || method.startsWith('notifications/') || !hasId) {
    return { isNotification: true };
  }

  const id = body.id ?? null;
  const params =
    body.params && typeof body.params === 'object'
      ? (body.params as Record<string, unknown>)
      : {};

  try {
    if (method === 'initialize') {
      const negotiatedVersion = resolveNegotiatedProtocolVersion(params.protocolVersion);
      const sessionId = `dh_mcp_${crypto.randomUUID().slice(0, 12)}`;
      const now = Date.now();
      pruneMcpSessions(now);
      activeMcpSessions.set(sessionId, now);
      return {
        isNotification: false,
        newSessionId: sessionId,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiatedVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: {
              name: MCP_SERVER_NAME,
              version: MCP_SERVER_VERSION,
            },
            instructions:
              'Digital Human Workbench MCP server. Default TTS engine is Breeze Cloud (breeze-api); call workbench_get_status first to inspect project assets and TTS/worker readiness.',
          },
        },
      };
    }

    if (method === 'ping') {
      return { isNotification: false, response: { jsonrpc: '2.0', id, result: {} } };
    }

    if (method === 'logging/setLevel') {
      return { isNotification: false, response: { jsonrpc: '2.0', id, result: {} } };
    }

    if (method === 'prompts/list') {
      return { isNotification: false, response: { jsonrpc: '2.0', id, result: { prompts: [] } } };
    }

    if (method === 'tools/list') {
      return {
        isNotification: false,
        response: {
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOLS },
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = String(params.name || '');
      const toolArgs = (params.arguments || {}) as Record<string, unknown>;
      const execRes = await callMcpTool(toolName, toolArgs);
      return {
        isNotification: false,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  execRes.ok
                    ? { ok: true, durationMs: execRes.durationMs, data: execRes.result }
                    : {
                        ok: false,
                        durationMs: execRes.durationMs,
                        error: execRes.error,
                        errorCode: execRes.errorCode,
                      },
                  null,
                  2,
                ),
              },
            ],
            isError: !execRes.ok,
          },
        },
      };
    }

    if (method === 'resources/list') {
      return {
        isNotification: false,
        response: {
          jsonrpc: '2.0',
          id,
          result: { resources: MCP_RESOURCES },
        },
      };
    }

    if (method === 'resources/templates/list') {
      return {
        isNotification: false,
        response: {
          jsonrpc: '2.0',
          id,
          result: { resourceTemplates: [] },
        },
      };
    }

    if (method === 'resources/read') {
      const uri = String(params.uri || '');
      const data = await readMcpResource(uri);
      return {
        isNotification: false,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: 'application/json',
                text: JSON.stringify(data, null, 2),
              },
            ],
          },
        },
      };
    }

    return {
      isNotification: false,
      response: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      },
    };
  } catch (err) {
    const pub = toPublicError(err);
    return {
      isNotification: false,
      response: {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: `${pub.error}（${pub.code}）`,
        },
      },
    };
  }
}

function parseListLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 20;
  const n = typeof raw === 'number' ? raw : Number(String(raw));
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new PublicApiError('INVALID_ARGUMENT', 'limit 必须是 1 到 100 的整数');
  }
  return n;
}

mcpRouter.get('/', (req, res) => {
  const accept = String(req.headers.accept || '').toLowerCase();
  const wantsSse =
    accept.includes('text/event-stream') && !accept.includes('application/json');

  if (wantsSse) {
    if (activeMcpSseClients >= MCP_MAX_SSE_CLIENTS) {
      res.status(429).json({ error: 'Too many concurrent MCP SSE connections' });
      return;
    }
    activeMcpSseClients += 1;
    const incomingSession = req.header('mcp-session-id');
    if (incomingSession) {
      if (!activeMcpSessions.has(incomingSession)) {
        activeMcpSseClients = Math.max(0, activeMcpSseClients - 1);
        res.status(404).json({ error: 'Unknown or expired MCP session' });
        return;
      }
      activeMcpSessions.set(incomingSession, Date.now());
      res.setHeader('Mcp-Session-Id', incomingSession);
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(': digital-human-workbench mcp sse connected\n\n');

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 25_000);
    keepalive.unref?.();

    let closed = false;
    req.on('close', () => {
      if (closed) return;
      closed = true;
      activeMcpSseClients = Math.max(0, activeMcpSseClients - 1);
      clearInterval(keepalive);
      if (!res.writableEnded) {
        res.end();
      }
    });
    return;
  }

  res.json({
    ok: true,
    protocol: 'MCP JSON-RPC 2.0 (Streamable HTTP)',
    protocolVersion: MCP_PROTOCOL_VERSION,
    supportedProtocolVersions: SUPPORTED_MCP_PROTOCOL_VERSIONS,
    serverInfo: {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    endpoint: `${config.publicApiBase}/mcp`,
    tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
    resources: MCP_RESOURCES,
    stats: getMcpStats(),
  });
});

mcpRouter.delete('/', (req, res) => {
  const incomingSession = req.header('mcp-session-id');
  if (!incomingSession || !activeMcpSessions.has(incomingSession)) {
    res.status(404).json({ error: 'Unknown or expired MCP session' });
    return;
  }
  activeMcpSessions.delete(incomingSession);
  res.status(204).end();
});

mcpRouter.post('/', async (req, res) => {
  const incomingSession = req.header('mcp-session-id');
  const incomingProto = req.header('mcp-protocol-version');
  const isInitializeCall = Array.isArray(req.body)
    ? req.body.some((item) => item && typeof item === 'object' && (item as { method?: string }).method === 'initialize')
    : Boolean(req.body && typeof req.body === 'object' && (req.body as { method?: string }).method === 'initialize');

  if (incomingSession && !isInitializeCall) {
    if (!activeMcpSessions.has(incomingSession)) {
      res.status(404).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unknown or expired MCP session' },
      });
      return;
    }
    activeMcpSessions.set(incomingSession, Date.now());
  }
  if (incomingSession) {
    res.setHeader('Mcp-Session-Id', incomingSession);
  }
  if (incomingProto) {
    res.setHeader('MCP-Protocol-Version', resolveNegotiatedProtocolVersion(incomingProto));
  }

  // Support JSON-RPC 2.0 batch requests
  if (Array.isArray(req.body)) {
    if (req.body.length === 0) {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: empty JSON-RPC batch' },
      });
      return;
    }
    const outcomes = await Promise.all(
      req.body.map((item) => handleSingleJsonRpcRequest(item as JsonRpcRequestBody)),
    );
    const createdSession = outcomes.find((o) => o.newSessionId)?.newSessionId;
    if (createdSession) {
      res.setHeader('Mcp-Session-Id', createdSession);
    }
    const responses = outcomes.filter((o) => !o.isNotification && o.response).map((o) => o.response);
    if (responses.length === 0) {
      res.status(202).end();
      return;
    }
    res.json(responses);
    return;
  }

  const body = req.body as JsonRpcRequestBody;
  if (!body || typeof body !== 'object' || body.jsonrpc !== '2.0') {
    res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    });
    return;
  }

  const outcome = await handleSingleJsonRpcRequest(body);
  if (outcome.newSessionId) {
    res.setHeader('Mcp-Session-Id', outcome.newSessionId);
  }
  if (outcome.isNotification) {
    res.status(202).end();
    return;
  }
  res.json(outcome.response);
});

// Express Router for Workbench UI Agent & MCP management at /api
export const agentMcpApiRouter: express.Router = express.Router();

agentMcpApiRouter.get('/mcp/info', (_req, res) => {
  const endpointUrl = `${config.publicApiBase}/mcp`;
  const bridgeScriptPath = path
    .join(config.repoRoot, 'scripts', 'mcp-stdio-bridge.mjs')
    .replace(/\\/g, '/');
  const bearer = `Bearer ${config.apiAuthToken}`;
  const codexConfigSnippet = `[mcp_servers.digital-human-workbench]\nurl = "${endpointUrl}"\nhttp_headers = { Authorization = "${bearer}" }`;
  const codexCliCommand = `codex mcp add digital-human-workbench --url ${endpointUrl} --bearer-token-env-var WORKBENCH_AUTH_TOKEN`;
  const codexStdioConfigSnippet = `[mcp_servers.digital-human-workbench]\ncommand = "node"\nargs = ["${bridgeScriptPath}"]\nenv = { WORKBENCH_MCP_URL = "${endpointUrl}", WORKBENCH_AUTH_TOKEN = "${config.apiAuthToken}" }`;

  res.json({
    ok: true,
    endpointUrl,
    protocolVersion: MCP_PROTOCOL_VERSION,
    supportedProtocolVersions: SUPPORTED_MCP_PROTOCOL_VERSIONS,
    supportedClients: ['OpenAI Codex (CLI / Desktop)', 'Antigravity', 'Claude / Cursor (Streamable HTTP)'],
    serverName: MCP_SERVER_NAME,
    serverVersion: MCP_SERVER_VERSION,
    llmConfigured: Boolean(config.agentApiKey),
    llmModel: config.agentApiKey ? config.agentModel : 'local-mcp-agent',
    tools: MCP_TOOLS,
    resources: MCP_RESOURCES,
    stats: getMcpStats(),
    clientConfigSnippet: {
      mcpServers: {
        'digital-human-workbench': {
          url: endpointUrl,
          headers: {
            Authorization: bearer,
          },
        },
      },
    },
    codexConfigSnippet,
    codexCliCommand,
    codexStdioConfigSnippet,
  });
});

agentMcpApiRouter.post('/agent/run', async (req, res) => {
  try {
    const prompt = String(req.body?.prompt || '').trim();
    const projectId = String(req.body?.projectId || 'proj_default');
    if (!prompt) {
      res.status(400).json({ error: '请输入要让 Agent 执行的任务指令' });
      return;
    }
    const result = await runWorkbenchAgent(prompt, projectId);
    res.json(result);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

agentMcpApiRouter.post('/mcp/logs/clear', (_req, res) => {
  callHistory.length = 0;
  res.json({ ok: true, stats: getMcpStats() });
});

agentMcpApiRouter.post('/agent/benchmark', async (req, res) => {
  const projectId = String(req.body?.projectId || 'proj_default');
  const checks: Array<{ name: string; ok: boolean; durationMs: number; detail: string }> = [];
  const t0 = performance.now();

  const runCheck = async (name: string, tool: string, args: Record<string, unknown>) => {
    const r = await callMcpTool(tool, args);
    checks.push({
      name,
      ok: r.ok,
      durationMs: r.durationMs,
      detail: summarizeToolResult(tool, r),
    });
  };

  await runCheck('状态探测 (workbench_get_status)', 'workbench_get_status', { projectId });
  await runCheck('项目检索 (workbench_list_projects)', 'workbench_list_projects', {});
  await runCheck('素材检索 (workbench_list_assets)', 'workbench_list_assets', {
    projectId,
    limit: 10,
  });

  const totalMs = Math.round(performance.now() - t0);
  const allOk = checks.every((c) => c.ok);
  res.json({
    ok: allOk,
    totalMs,
    checks,
    stats: getMcpStats(),
  });
});
