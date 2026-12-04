import { hasLatinWords, userFacingProviderMessage } from '@dh/shared';
import type {
  AssetKind,
  AssetRecord,
  AvatarClipGenerationRequest,
  AvatarClipGenerationResponse,
  AvatarProfileConfigureResponse,
  AvatarProfileCreateRequest,
  AvatarProfileRecord,
  AvatarProfileUpdateRequest,
  BreezeCloudClonePreviewResponse,
  BreezeCloudConfigDeleteResponse,
  BreezeCloudConfigUpdateRequest,
  BreezeCloudConfigUpdateResponse,
  BreezeCloudDesignPreviewResponse,
  BreezeCloudModelId,
  BreezeCloudPreflightResponse,
  BreezeCloudStatusResponse,
  BreezeCloudVerifyRequest,
  BreezeCloudVoice,
  BreezeCloudVoiceListResponse,
  DraftRecord,
  HeyGenAvatarModel,
  HeyGenConfigDeleteResponse,
  HeyGenConfigUpdateRequest,
  HeyGenConfigUpdateResponse,
  HeyGenPreflightResponse,
  HeyGenResolution,
  HeyGenStatusResponse,
  HeyGenVerifyRequest,
  JobRecord,
  Timeline,
} from '@dh/shared';
import type { ResolvedAssetMedia } from '@dh/templates';

export interface AssetWithPreview extends AssetRecord {
  previewUrl: string | null;
}

export interface HealthInfo {
  ok: boolean;
  workerOnline: boolean;
  version?: string;
  ffmpegAvailable?: boolean;
}

export interface BreezeStatus {
  installed: boolean;
  running: boolean;
  modelLoaded: boolean;
  loading: boolean;
  device: string | null;
  gpuName: string | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  error: string | null;
  modelDownloaded?: boolean;
  breezeDir?: string;
  modelDir?: string;
}

export type BreezeDeployMirror = 'auto' | 'hf-mirror' | 'official';

export type BreezeDeployStage =
  | 'idle'
  | 'preflight'
  | 'source'
  | 'venv'
  | 'deps'
  | 'model'
  | 'verify'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface BreezeDeployStepState {
  key: 'preflight' | 'source' | 'venv' | 'deps' | 'model' | 'verify';
  label: string;
  status: 'pending' | 'running' | 'done' | 'skipped' | 'error';
  detail: string;
}

export interface BreezeHardwareCheckItem {
  key: string;
  label: string;
  required: string;
  actual: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface BreezeDeployPreflight {
  checkedAt: string;
  hardware: {
    gpuAvailable: boolean;
    gpuName: string | null;
    vramTotalMb: number | null;
    ramTotalMb: number;
    cpuCores: number;
    diskFreeGb: number | null;
    targetDrive: string;
  };
  tools: {
    pythonFound: boolean;
    pythonCmd: string | null;
    pythonVersion: string | null;
    pythonSupported: boolean;
    gitFound: boolean;
    gitVersion: string | null;
  };
  existing: {
    sourceReady: boolean;
    serverScriptReady: boolean;
    venvReady: boolean;
    modelReady: boolean;
    installed: boolean;
  };
  paths: {
    runtimeRoot: string;
    breezeDir: string;
    breezeVenvDir: string;
    breezePython: string;
    breezeModelDir: string;
    hfHome: string;
  };
  network: {
    githubReachable: boolean;
    hfOfficialReachable: boolean;
    hfMirrorReachable: boolean;
    recommendedMirror: 'hf-mirror' | 'official';
  };
  requirements: {
    minVramGb: number;
    eagerVramGb: number;
    fastPathVramGb: number;
    minRamGb: number;
    minDiskGb: number;
    modelSizeGb: number;
    totalDownloadGb: string;
    pythonRange: string;
    licenseNote: string;
  };
  checks: BreezeHardwareCheckItem[];
  canDeploy: boolean;
  recommendedMode: 'local' | 'cloud';
  warnings: string[];
  blockers: string[];
}

export interface BreezeDeployState {
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled';
  stage: BreezeDeployStage;
  progress: number;
  detail: string;
  mirror: BreezeDeployMirror;
  resolvedHfEndpoint: string | null;
  steps: BreezeDeployStepState[];
  logs: string[];
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export interface SystemMetrics {
  timestamp: string;
  cpuPercent: number;
  cpuCores: number;
  ramUsedMb: number;
  ramTotalMb: number;
  ramPercent: number;
  gpuProbeDone?: boolean;
  gpuAvailable: boolean;
  gpuName: string | null;
  gpuUtilPercent: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  vramPercent: number | null;
  gpuTempC: number | null;
  refreshMs?: number;
}

export interface NarrationProgress {
  requestId: string;
  stage: string;
  progress: number;
  detail: string;
  logs: string[];
  status: 'running' | 'completed' | 'failed' | 'degraded';
  startedAt: number;
  updatedAt: number;
}

export interface AvatarClipsProgress {
  requestId: string;
  stage: string;
  progress: number;
  detail: string;
  totalClips: number;
  completedClips: number;
  currentClipIndex: number;
  currentClipDurationSec: number;
  totalAvatarDurationSec: number;
  billedSeconds: number;
  channel?: string;
  logs: string[];
  status: 'running' | 'completed' | 'failed' | 'degraded';
  startedAt: number;
  updatedAt: number;
}

export class AssetUploadError extends Error {
  readonly assetId: string;

  constructor(message: string, assetId: string) {
    super(message);
    this.name = 'AssetUploadError';
    this.assetId = assetId;
  }
}

export interface CreateNarrationPayload {
  requestId?: string;
  text?: string;
  voice?: string;
  cloudVoiceId?: string;
  cloudModelId?: BreezeCloudModelId;
  languageCode?: string;
  volume?: number;
  useSpeakerBoost?: boolean;
  withTimestamps?: boolean;
  audioAssetId?: string;
  engine?: 'breeze-local' | 'breeze-api' | 'edge-tts' | 'windows-sapi';
  mode?: 'design' | 'clone' | 'direction';
  instruction?: string;
  refAudioAssetId?: string;
  refText?: string;
  cfgScale?: number;
  temperature?: number;
  depthTemperature?: number;
  topK?: number;
  topP?: number;
  repetitionPenalty?: number;
  doSample?: boolean;
  maxNewTokens?: number;
  seed?: number;
  speed?: number;
  pacePreset?: 'very-slow' | 'slow' | 'normal' | 'fast' | 'very-fast';
  paragraphPauseMs?: number;
  normalizeLoudness?: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  readonly errorCode?: string;
  readonly requestId?: string;
  readonly channel?: string;
  readonly details?: unknown;
  readonly rawMessage?: string;

  constructor(
    message: string,
    opts: {
      status: number;
      errorCode?: string;
      requestId?: string;
      channel?: string;
      details?: unknown;
      rawMessage?: string;
    },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = opts.status;
    this.errorCode = opts.errorCode;
    this.requestId = opts.requestId;
    this.channel = opts.channel;
    this.details = opts.details;
    this.rawMessage = opts.rawMessage;
  }
}

function summarizeApiDetails(details: unknown): string | null {
  if (!details) return null;
  if (typeof details === 'string' && details.trim()) return details.trim();
  if (Array.isArray(details)) {
    const items = details
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
    return items.length > 0 ? items.slice(0, 3).join('；') : null;
  }
  if (typeof details === 'object') {
    const rec = details as Record<string, unknown>;
    if (Array.isArray(rec.formErrors) && rec.formErrors.length > 0) {
      return rec.formErrors.map(String).slice(0, 2).join('；');
    }
  }
  return null;
}

function localizeApiMessage(message: string, status?: number, errorCode?: string): string {
  const code = (errorCode || '').toLowerCase();

  // Local auth / origin / host errors
  if (code === 'unauthorized' && status === 401 && /local authentication token/i.test(message)) {
    return '本地安全令牌已失效或缺失，请刷新页面重新建立会话。';
  }
  if (code === 'cors_origin_forbidden' || code === 'host_forbidden') {
    if (code === 'host_forbidden' && message && /127\.0\.0\.1:\d+/.test(message)) return message;
    return '请求来源受安全策略拦截，请通过本机回环地址访问工作台，或配置允许的主机名。';
  }

  // Upload / payload / JSON errors
  if (code === 'payload_too_large' || status === 413) {
    return '上传文件或请求内容超出大小限制，请压缩素材体积后重试。';
  }
  if (code === 'invalid_json') {
    return '请求数据格式异常，请刷新页面后重试。';
  }
  if (code === 'ffmpeg_missing' || code === 'media_probe_failed') {
    if (code === 'ffmpeg_missing' || /未安装 FFmpeg|未找到 ffprobe|ENOENT/i.test(message)) {
      return '未检测到 FFmpeg / FFprobe，素材未标记为损坏。请点击右上角「环境体检」安装修复后再重试。';
    }
    return '媒体文件解析失败，请确认文件完整且格式受支持。';
  }
  if (code === 'invalid_audio_asset') {
    return '所选素材不是已就绪的有效音频文件，请重新选择或上传音频素材。';
  }

  // Kaikou / Python DSP errors
  if (code === 'kaikou_dsp_not_installed') {
    return '本机未安装 Python 音质精修依赖（librosa / pyloudnorm / soundfile / scipy），可直接跳过精修使用原始参考音频，或执行 pip install librosa pyloudnorm soundfile scipy 后重试。';
  }
  if (code === 'forbidden_voice_cleanup') {
    return '为保护账号内已有音色，仅允许清理本次试听流程自动创建的临时云端音色。';
  }

  // HeyGen & Breeze Cloud provider errors
  if (code === 'heygen_preflight_blocked') {
    return message;
  }
  if (code === 'missing_api_key') {
    return '尚未配置云端 API Key，请先在右上角对应配置抽屉中填写并保存。';
  }
  if (
    code === 'insufficient_credit' ||
    code === 'audio_processing_error' ||
    code === 'rate_limit_exceeded' ||
    code === 'rate_limited' ||
    status === 402 ||
    status === 429 ||
    /insufficient_credit|requires \d+ credits|insufficient credits|audio_processing_error/i.test(message)
  ) {
    return userFacingProviderMessage({ status, code, message }).message;
  }
  if (code === 'heygen_asset_upload_network_error' || /heygen_asset_upload_network_error/i.test(message)) {
    return '上传形象到 HeyGen 时网络失败，请检查网络后重试。本次不会重复扣费。';
  }
  if (
    code === 'auth_required' ||
    code === 'invalid_api_key' ||
    (status === 401 && /unauthorized|authentication required|invalid api key/i.test(message))
  ) {
    return '云端 API Key 无效或已过期，请点击右上角对应配置抽屉更新并重新校验密钥。';
  }
  if (code === 'unconfigured') {
    return message || '尚未配置云端 API Key，请先在右上角对应配置抽屉中填写并保存。';
  }
  if (code === 'invalid_avatar_video' || code === 'heygen_video_too_large') {
    return '上游返回的视频文件异常或超出大小限制，请重新发起生成。';
  }

  // Draft / asset / render workflow errors
  if (code === 'draft_conflict' || /Draft conflict|草稿版本冲突/i.test(message)) {
    return /草稿版本冲突/.test(message)
      ? message
      : '草稿版本已更新（其他窗口或任务已保存新版本）。请重新加载最新草稿，或选择覆盖保存。';
  }
  if (code === 'asset_in_use') {
    return message;
  }
  if (code === 'open_folder_failed') {
    return '当前系统环境不支持自动打开本地文件夹，请点击「复制路径」后手动打开。';
  }
  if (/spawn (ffmpeg|ffprobe) ENOENT/i.test(message)) {
    return '未检测到 FFmpeg / FFprobe 音视频组件，请点击右上角「环境体检」一键安装修复。';
  }
  if (/LEASE_EXPIRED|Render worker/i.test(message)) {
    return '本地渲染任务超时或 Render Worker 未在线，请点击右上角「环境体检」检查渲染浏览器与 Worker 状态后重试。';
  }
  if (/Failed to fetch|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|network_error/i.test(message)) {
    return '网络连接失败，请检查网络或代理后重试。';
  }
  if (/Invalid timeline/i.test(message)) {
    return '时间轴校验未通过，请检查字幕内容与片段时长设置。';
  }
  if (/Timeline validation failed after avatar generation/i.test(message)) {
    return '生成的数字人片段与当前时间轴时长不匹配，请查看详细原因后重新生成。';
  }
  if (message && /[\u4e00-\u9fff]/.test(message) && !hasLatinWords(message)) {
    return message;
  }
  if (message && /[\u4e00-\u9fff]/.test(message)) {
    const cleaned = userFacingProviderMessage({ status, code, message }).message;
    if (!hasLatinWords(cleaned)) return cleaned;
  }
  return userFacingProviderMessage({ status, code, message }).message;
}

export function technicalApiDetail(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return undefined;
  const lines: string[] = [];
  if (err.rawMessage && err.rawMessage !== err.message) lines.push(err.rawMessage);
  if (err.errorCode) lines.push(`错误码：${err.errorCode}`);
  if (err.requestId) lines.push(`请求编号：${err.requestId}`);
  if (typeof err.status === 'number' && err.status > 0) lines.push(`HTTP ${err.status}`);
  return lines.length > 0 ? lines.join('\n') : undefined;
}

export function formatApiError(err: unknown): string {
  if (err instanceof ApiError) {
    const baseMsg = localizeApiMessage(err.message, err.status, err.errorCode);
    const detailText = summarizeApiDetails(err.details);
    if (
      detailText &&
      !baseMsg.includes(detailText) &&
      /[\u4e00-\u9fff]/.test(detailText) &&
      !hasLatinWords(detailText)
    ) {
      return `${baseMsg} ${detailText}`;
    }
    return baseMsg;
  }
  const raw = err instanceof Error ? err.message : String(err);
  return localizeApiMessage(raw);
}

function getLocalAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  const tok = (window as unknown as { __DHW_TOKEN__?: unknown }).__DHW_TOKEN__;
  return typeof tok === 'string' && tok.trim() ? tok.trim() : null;
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getLocalAuthToken();
  const headers = new Headers(init?.headers);
  if (token && !headers.has('X-Workbench-Token') && !headers.has('Authorization')) {
    headers.set('X-Workbench-Token', token);
  }
  let resp: Response;
  try {
    resp = await fetch(url, { ...init, headers });
  } catch (networkErr) {
    const msg = networkErr instanceof Error ? networkErr.message : String(networkErr);
    throw new ApiError(`无法连接到本地工作台服务，请确认 API 服务已启动或刷新页面重试。（${msg}）`, {
      status: 0,
      errorCode: 'NETWORK_ERROR',
    });
  }
  const rawText = await resp.text();
  let data: Record<string, unknown> | null = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      data = null;
    }
  }
  if (!resp.ok) {
    const msg =
      typeof data?.error === 'string' && data.error.trim()
        ? data.error
        : rawText.trim() || `HTTP ${resp.status}`;
    const resolvedCode =
      typeof data?.errorCode === 'string'
        ? data.errorCode
        : typeof data?.code === 'string'
          ? data.code
          : undefined;
    throw new ApiError(msg, {
      status: resp.status,
      errorCode: resolvedCode,
      requestId: typeof data?.requestId === 'string' ? data.requestId : undefined,
      channel: typeof data?.channel === 'string' ? data.channel : undefined,
      details: data?.details,
      rawMessage: typeof data?.rawError === 'string' ? data.rawError : undefined,
    });
  }
  if (data === null) {
    throw new ApiError(`Invalid JSON response (HTTP ${resp.status})`, {
      status: resp.status,
    });
  }
  return data as T;
}

export async function getHealth() {
  return jsonFetch<HealthInfo>('/health');
}

export async function getSystemMetrics() {
  return jsonFetch<SystemMetrics>('/api/system/metrics');
}

export type EnvCheckStatus = 'pass' | 'warn' | 'fail';
export type EnvRepairAction =
  | 'all'
  | 'runtime-dirs'
  | 'secrets'
  | 'ffmpeg'
  | 'chromium'
  | 'python-dsp';

export interface EnvCheckItem {
  key: string;
  label: string;
  status: EnvCheckStatus;
  current: string;
  required: string;
  detail: string;
  repairable: boolean;
  repairAction?: Exclude<EnvRepairAction, 'all'>;
}

export interface EnvDoctorReport {
  overall: EnvCheckStatus;
  passCount: number;
  warnCount: number;
  failCount: number;
  checkedAt: string;
  appVersion: string;
  platform: string;
  runtimeRoot: string;
  dataDir?: string;
  items: EnvCheckItem[];
}

export interface EnvRepairResult {
  ok: boolean;
  action: EnvRepairAction;
  logs: string[];
  report: EnvDoctorReport;
}

export async function getEnvDoctorCheck() {
  return jsonFetch<EnvDoctorReport>('/api/system/env-check');
}

export async function runEnvDoctorRepair(action: EnvRepairAction = 'all') {
  return jsonFetch<EnvRepairResult>('/api/system/env-repair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
}

export function subscribeSystemMetricsStream(
  onData: (metrics: SystemMetrics) => void,
  onModeChange?: (mode: 'sse' | 'poll') => void,
): () => void {
  let closed = false;
  let pollTimer: number | null = null;
  let es: EventSource | null = null;

  const startFallbackPoll = () => {
    if (closed || pollTimer !== null) return;
    onModeChange?.('poll');
    const tick = () => {
      getSystemMetrics()
        .then((m) => {
          if (!closed) onData(m);
        })
        .catch(() => {});
    };
    tick();
    pollTimer = window.setInterval(tick, 1000);
  };

  if (typeof EventSource !== 'undefined') {
    try {
      const token = getLocalAuthToken();
      const streamUrl = token
        ? `/api/system/metrics/stream?token=${encodeURIComponent(token)}`
        : '/api/system/metrics/stream';
      es = new EventSource(streamUrl);
      es.onopen = () => {
        if (!closed) onModeChange?.('sse');
        if (pollTimer !== null) {
          window.clearInterval(pollTimer);
          pollTimer = null;
        }
      };
      es.onmessage = (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse(ev.data) as SystemMetrics;
          onData(parsed);
        } catch {
          // ignore malformed event
        }
      };
      es.onerror = () => {
        if (closed) return;
        // Start fast poll while EventSource reconnects
        startFallbackPoll();
      };
    } catch {
      startFallbackPoll();
    }
  } else {
    startFallbackPoll();
  }

  return () => {
    closed = true;
    if (es) {
      es.close();
      es = null;
    }
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };
}

export async function getNarrationProgress(requestId: string) {
  return jsonFetch<NarrationProgress>(`/api/narrations/progress/${encodeURIComponent(requestId)}`);
}

export async function getBreezeStatus() {
  return jsonFetch<BreezeStatus>('/api/breeze/status');
}

export async function rescanBreezeLocal() {
  return jsonFetch<BreezeStatus>('/api/breeze/rescan', { method: 'POST' });
}

export async function setBreezeLocalPaths(payload: {
  breezeModelDir?: string;
  breezeDir?: string;
  breezePython?: string;
}) {
  return jsonFetch<BreezeStatus>('/api/breeze/local-paths', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function startBreezeServer() {
  return jsonFetch<BreezeStatus>('/api/breeze/start', { method: 'POST' });
}

export async function unloadBreezeVram() {
  return jsonFetch<BreezeStatus>('/api/breeze/unload', { method: 'POST' });
}

export async function stopBreezeServer() {
  return jsonFetch<BreezeStatus>('/api/breeze/stop', { method: 'POST' });
}

export async function getBreezeDeployPreflight() {
  return jsonFetch<BreezeDeployPreflight>('/api/breeze/deploy/preflight');
}

export async function getBreezeDeployStatus() {
  return jsonFetch<BreezeDeployState>('/api/breeze/deploy/status');
}

export async function startBreezeLocalDeploy(options?: {
  mirror?: BreezeDeployMirror;
  forceVerifyModel?: boolean;
}) {
  return jsonFetch<BreezeDeployState>('/api/breeze/deploy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options ?? {}),
  });
}

export async function cancelBreezeLocalDeploy() {
  return jsonFetch<BreezeDeployState>('/api/breeze/deploy/cancel', {
    method: 'POST',
  });
}

export async function listProjects() {
  return jsonFetch<{ projects: Array<{ id: string; name: string; createdAt: string }> }>(
    '/api/projects',
  );
}

export async function createProject(name: string) {
  return jsonFetch<{ project: { id: string; name: string; createdAt: string } }>(
    '/api/projects',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    },
  );
}

export async function listAssets(projectId: string) {
  return jsonFetch<{ assets: AssetWithPreview[] }>(
    `/api/video-projects/${projectId}/assets`,
  );
}

export async function deleteAsset(projectId: string, assetId: string) {
  return jsonFetch<{ deleted: boolean; assetId: string }>(
    `/api/video-projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(assetId)}`,
    { method: 'DELETE' },
  );
}

export async function listProjectJobs(projectId: string) {
  return jsonFetch<{ jobs: JobRecord[] }>(
    `/api/video-projects/${encodeURIComponent(projectId)}/jobs`,
  );
}

export async function createDemoAssets(projectId: string) {
  return jsonFetch<{ assets: AssetWithPreview[]; message?: string }>(
    `/api/video-projects/${projectId}/demo-assets`,
    { method: 'POST' },
  );
}

async function putUploadWithRetry(
  projectId: string,
  assetId: string,
  initialUrl: string,
  file: Blob,
): Promise<void> {
  let uploadUrl = initialUrl;
  let lastMessage = '上传失败，请重试';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const putResp = await fetch(uploadUrl, { method: 'PUT', body: file });
      if (putResp.ok) return;
      lastMessage = `上传被拒绝（HTTP ${putResp.status}），请重试`;
    } catch {
      lastMessage = '上传连接中断，请重试';
    }
    if (attempt === 2) break;
    const refreshed = await jsonFetch<{ uploadUrl: string }>(
      `/api/video-projects/${projectId}/assets/${assetId}/upload-url`,
      { method: 'POST' },
    );
    uploadUrl = refreshed.uploadUrl;
  }
  await jsonFetch(`/api/video-projects/${projectId}/assets/${assetId}/fail`, {
    method: 'POST',
  }).catch(() => undefined);
  throw new Error(lastMessage);
}

export async function uploadAssetFile(
  projectId: string,
  kind: AssetKind,
  file: File,
): Promise<AssetWithPreview> {
  const initRes = await jsonFetch<{
    assetId: string;
    uploadUrl: string;
  }>(`/api/video-projects/${projectId}/assets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind,
      name: file.name,
      mimeType: file.type || 'application/octet-stream',
    }),
  });

  try {
    await putUploadWithRetry(projectId, initRes.assetId, initRes.uploadUrl, file);
  } catch (err) {
    const message = err instanceof Error ? err.message : '上传失败，请重试';
    throw new AssetUploadError(message, initRes.assetId);
  }

  const done = await jsonFetch<{ asset: AssetWithPreview }>(
    `/api/video-projects/${projectId}/assets/${initRes.assetId}/complete`,
    { method: 'POST' },
  );
  return done.asset;
}

export async function retryAssetUpload(
  projectId: string,
  assetId: string,
  file: File,
): Promise<AssetWithPreview> {
  const refreshed = await jsonFetch<{ uploadUrl: string }>(
    `/api/video-projects/${projectId}/assets/${assetId}/upload-url`,
    { method: 'POST' },
  );
  await putUploadWithRetry(projectId, assetId, refreshed.uploadUrl, file);
  const done = await jsonFetch<{ asset: AssetWithPreview }>(
    `/api/video-projects/${projectId}/assets/${assetId}/complete`,
    { method: 'POST' },
  );
  return done.asset;
}

export async function createNarration(
  projectId: string,
  payload: CreateNarrationPayload,
) {
  return jsonFetch<{
    jobId: string;
    narrationAssetId: string;
    provider: string;
    inferenceMs?: number;
    durationMs: number;
    audioUrl: string;
    captions: Timeline['captions'];
  }>(`/api/video-projects/${projectId}/narrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function generateDraft(
  projectId: string,
  payload: {
    narrationAssetId: string;
    portraitAssetId?: string;
    layoutMode?: 'full-avatar' | 'with-broll';
    avatarProfileId?: string;
    brollAssetIds?: string[];
    musicAssetId?: string;
    captions?: Timeline['captions'];
  },
) {
  return jsonFetch<{
    jobId: string;
    engine: string;
    draft: DraftRecord;
    timeline: Timeline;
    assetUrls: Record<string, ResolvedAssetMedia>;
  }>(`/api/video-projects/${projectId}/drafts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function generateAvatarClips(
  projectId: string,
  revision: number,
  options: AvatarClipGenerationRequest = {},
) {
  return jsonFetch<AvatarClipGenerationResponse>(
    `/api/video-projects/${encodeURIComponent(projectId)}/drafts/${revision}/avatar-clips`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options),
    },
  );
}

export async function updateDraft(
  projectId: string,
  baseRevision: number,
  timeline: Timeline,
  options?: { overwrite?: boolean },
) {
  return jsonFetch<{
    draft: DraftRecord;
    timeline: Timeline;
    assetUrls: Record<string, ResolvedAssetMedia>;
  }>(`/api/video-projects/${projectId}/drafts/${baseRevision}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeline, overwrite: options?.overwrite === true }),
  });
}

export async function submitRender(
  projectId: string,
  draftRevision: number,
  forceNew = false,
) {
  const idempotencyKey = forceNew
    ? `web-${projectId}-rev-${draftRevision}-${Date.now()}`
    : `web-${projectId}-rev-${draftRevision}`;
  return jsonFetch<{ jobId: string; job: JobRecord }>(
    `/api/video-projects/${projectId}/renders`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ draftRevision }),
    },
  );
}

export async function getJobStatus(jobId: string) {
  return jsonFetch<{ job: JobRecord; result: Record<string, unknown> | null }>(
    `/api/video-jobs/${jobId}`,
  );
}

export async function getJobDownload(jobId: string) {
  return jsonFetch<{ downloadUrl: string; outputKey: string }>(
    `/api/video-jobs/${jobId}/download`,
  );
}

export interface McpToolSummary {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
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
  recentCalls: Array<{
    id: string;
    tool: string;
    ok: boolean;
    durationMs: number;
    timestamp: string;
    argsSummary?: string;
    resultSummary?: string;
    error?: string;
  }>;
}

export interface McpInfoResponse {
  ok: boolean;
  endpointUrl: string;
  protocolVersion: string;
  supportedProtocolVersions?: string[];
  supportedClients?: string[];
  serverName: string;
  serverVersion: string;
  llmConfigured: boolean;
  llmModel: string;
  tools: McpToolSummary[];
  stats: McpStatsSnapshot;
  clientConfigSnippet: Record<string, unknown>;
  codexConfigSnippet?: string;
  codexCliCommand?: string;
  codexStdioConfigSnippet?: string;
}

export interface AgentStepTrace {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  durationMs: number;
  summary: string;
  error?: string;
}

export interface AgentRunResponse {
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
    captions?: Timeline['captions'];
    draft?: DraftRecord;
    timeline?: Timeline;
    assetUrls?: Record<string, ResolvedAssetMedia>;
    renderJob?: JobRecord;
  };
  mcpStats: McpStatsSnapshot;
}

export interface AgentBenchmarkResponse {
  ok: boolean;
  totalMs: number;
  checks: Array<{ name: string; ok: boolean; durationMs: number; detail: string }>;
  stats: McpStatsSnapshot;
}

export async function getMcpInfo() {
  return jsonFetch<McpInfoResponse>('/api/mcp/info');
}

export async function runAgentTask(prompt: string, projectId: string) {
  return jsonFetch<AgentRunResponse>('/api/agent/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, projectId }),
  });
}

export async function clearMcpLogs() {
  return jsonFetch<{ ok: boolean; stats: McpStatsSnapshot }>('/api/mcp/logs/clear', {
    method: 'POST',
  });
}

export async function runAgentBenchmark(projectId: string) {
  return jsonFetch<AgentBenchmarkResponse>('/api/agent/benchmark', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId }),
  });
}

export async function getHeyGenStatus() {
  return jsonFetch<HeyGenStatusResponse>('/api/heygen/status');
}

export async function updateHeyGenConfig(payload: HeyGenConfigUpdateRequest) {
  const normalized: HeyGenConfigUpdateRequest = {
    ...(payload.apiKey !== undefined && payload.apiKey.trim()
      ? { apiKey: payload.apiKey.trim() }
      : {}),
    ...(payload.baseUrl !== undefined ? { baseUrl: payload.baseUrl.trim() } : {}),
    ...(payload.defaultModel !== undefined ? { defaultModel: payload.defaultModel } : {}),
    ...(payload.defaultResolution !== undefined
      ? { defaultResolution: payload.defaultResolution }
      : {}),
    ...(payload.verify !== undefined ? { verify: payload.verify } : {}),
  };
  return jsonFetch<HeyGenConfigUpdateResponse>('/api/heygen/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(normalized),
  });
}

export async function verifyHeyGenConfig(payload: HeyGenVerifyRequest = {}) {
  const normalized: HeyGenVerifyRequest = {
    ...(payload.apiKey !== undefined && payload.apiKey.trim()
      ? { apiKey: payload.apiKey.trim() }
      : {}),
    ...(payload.baseUrl !== undefined && payload.baseUrl.trim()
      ? { baseUrl: payload.baseUrl.trim() }
      : {}),
  };
  return jsonFetch<HeyGenStatusResponse>('/api/heygen/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(normalized),
  });
}

export async function deleteHeyGenConfig() {
  return jsonFetch<HeyGenConfigDeleteResponse>('/api/heygen/config', {
    method: 'DELETE',
  });
}

export async function getHeyGenPreflight(params?: {
  durationSec?: number;
  clipDurations?: number[];
  model?: HeyGenAvatarModel;
  resolution?: HeyGenResolution;
}) {
  const sp = new URLSearchParams();
  if (Array.isArray(params?.clipDurations) && params.clipDurations.length > 0) {
    sp.set(
      'clipDurations',
      params.clipDurations
        .filter((d) => Number.isFinite(d) && d > 0)
        .map((d) => String(Math.round(d * 100) / 100))
        .join(','),
    );
  }
  if (
    typeof params?.durationSec === 'number' &&
    Number.isFinite(params.durationSec) &&
    params.durationSec > 0
  ) {
    sp.set('durationSec', String(params.durationSec));
  }
  if (params?.model) {
    sp.set('model', params.model);
  }
  if (params?.resolution) {
    sp.set('resolution', params.resolution);
  }
  const qs = sp.toString();
  return jsonFetch<HeyGenPreflightResponse>(`/api/heygen/preflight${qs ? `?${qs}` : ''}`);
}

export async function listAvatarProfiles(projectId = 'proj_default') {
  return jsonFetch<{ profiles: AvatarProfileRecord[] }>(
    `/api/avatar-profiles?projectId=${encodeURIComponent(projectId)}`,
  );
}

export async function createAvatarProfile(payload: AvatarProfileCreateRequest) {
  return jsonFetch<AvatarProfileConfigureResponse>('/api/avatar-profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function updateAvatarProfile(
  profileId: string,
  payload: AvatarProfileUpdateRequest,
) {
  return jsonFetch<AvatarProfileConfigureResponse>(
    `/api/avatar-profiles/${encodeURIComponent(profileId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
}

export async function configureAvatarProfile(
  profileId: string,
  options?: { setAsDefault?: boolean },
) {
  return jsonFetch<AvatarProfileConfigureResponse>(
    `/api/avatar-profiles/${encodeURIComponent(profileId)}/configure`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options ?? {}),
    },
  );
}

export async function setDefaultAvatarProfile(profileId: string) {
  return jsonFetch<{ profile: AvatarProfileRecord }>(
    `/api/avatar-profiles/${encodeURIComponent(profileId)}/set-default`,
    { method: 'POST' },
  );
}

export async function deleteAvatarProfile(profileId: string) {
  return jsonFetch<{ deleted: boolean }>(
    `/api/avatar-profiles/${encodeURIComponent(profileId)}`,
    { method: 'DELETE' },
  );
}

export async function getAvatarClipsProgress(
  requestId: string,
): Promise<AvatarClipsProgress | null> {
  const token = getLocalAuthToken();
  const headers: Record<string, string> = {};
  if (token) headers['X-Workbench-Token'] = token;
  const res = await fetch(
    `/api/avatar-clips/progress/${encodeURIComponent(requestId)}`,
    { headers },
  );
  if (!res.ok) return null;
  return (await res.json()) as AvatarClipsProgress;
}

export interface ProjectRenderOutput {
  jobId: string;
  draftRevision: number | null;
  outputKey: string;
  downloadUrl: string;
  localPath: string;
  exists: boolean;
  sizeBytes: number;
  createdAt: string;
}

export interface ProjectAvatarClipOutput {
  id: string;
  name: string;
  mimeType: string;
  previewUrl: string;
  localPath: string;
  exists: boolean;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  sizeBytes: number;
  createdAt: string;
}

export interface ProjectVoiceClipOutput {
  id: string;
  name: string;
  mimeType: string;
  previewUrl: string;
  localPath: string;
  exists: boolean;
  durationMs: number | null;
  sizeBytes: number;
  createdAt: string;
}

export interface ProjectOutputsResponse {
  renders: ProjectRenderOutput[];
  avatarClips: ProjectAvatarClipOutput[];
  voiceClips?: ProjectVoiceClipOutput[];
  storageDirs: {
    rendersDir: string;
    avatarsDir: string;
    narrationsDir?: string;
    storageRoot?: string;
  };
}

export async function getLatestDraft(projectId: string) {
  return jsonFetch<{
    draft: DraftRecord | null;
    timeline: Timeline | null;
    assetUrls: Record<string, ResolvedAssetMedia>;
  }>(`/api/video-projects/${encodeURIComponent(projectId)}/drafts/latest`);
}

export function buildStorageDownloadHref(
  url: string,
  filename: string,
  defaultExt = '.mp4',
): string {
  const hasExt = /\.[a-z0-9]{2,5}$/i.test(filename);
  const safeName = hasExt ? filename : `${filename}${defaultExt}`;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}download=1&filename=${encodeURIComponent(safeName)}`;
}

export async function listProjectOutputs(projectId: string) {
  return jsonFetch<ProjectOutputsResponse>(
    `/api/video-projects/${encodeURIComponent(projectId)}/outputs`,
  );
}

export async function openLocalFolder(
  target: 'renders' | 'avatars' | 'narrations' | 'avatar-profiles' | 'assets' | 'storage',
  projectId = 'proj_default',
  assetId?: string,
) {
  return jsonFetch<{
    opened: boolean;
    projectId: string;
    target: string;
    assetId?: string;
    relativePath: string;
  }>('/api/workbench/open-folder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target, projectId, ...(assetId ? { assetId } : {}) }),
  });
}

export interface KaikouStatus {
  installed: boolean;
  pythonVersion: string;
  wpeSupported: boolean;
  breezeLoaded: boolean;
  breezeInstalled: boolean;
  breezeCloudConfigured?: boolean;
}

export interface KaikouDspStats {
  durationSec: number;
  floorDb: number;
  speechDb: number;
  snrDb: number;
  lufs: number | null;
  peakDb: number;
  clipped: number;
  tailDropDb: number;
  sampleRate: number;
}

export interface KaikouCleanRefResponse {
  asset: AssetWithPreview;
  report: {
    ok: boolean;
    before: KaikouDspStats;
    after: KaikouDspStats;
    denoised: boolean;
    wpeApplied: boolean;
    qualityPass: boolean;
    warnings: string[];
  };
}

export interface KaikouAuditionCandidate {
  blindLabel: string;
  sceneKey: string;
  sceneLabel: string;
  refAssetId: string;
  refText: string;
  auditionAssetId: string;
  audioUrl: string;
  durationSec: number;
  cloudVoiceId?: string | null;
}

export async function getKaikouStatus() {
  return jsonFetch<KaikouStatus>('/api/kaikou/status');
}

export async function kaikouCleanRef(payload: {
  projectId: string;
  assetId: string;
  sceneLabel: string;
  wpe?: boolean;
}) {
  return jsonFetch<KaikouCleanRefResponse>('/api/kaikou/clean-ref', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function kaikouRunAudition(payload: {
  projectId: string;
  engine?: 'breeze-local' | 'breeze-api';
  languageCode?: string;
  refs: Array<{
    sceneKey: string;
    label: string;
    assetId: string;
    refText: string;
  }>;
  auditionText?: string;
}) {
  return jsonFetch<{
    engine?: 'breeze-local' | 'breeze-api';
    auditionScript: string;
    candidates: KaikouAuditionCandidate[];
  }>('/api/kaikou/audition', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function kaikouCleanupCloudAudition(cloudVoiceIds: string[]) {
  return jsonFetch<{ deletedIds: string[]; failedIds: string[] }>(
    '/api/kaikou/audition/cleanup',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cloudVoiceIds }),
    },
  );
}

export interface SavedVoiceSceneRef {
  sceneKey: string;
  label: string;
  refAssetId: string;
  refText: string;
  refAudioUrl?: string | null;
  auditionAssetId?: string | null;
  auditionAudioUrl?: string | null;
  breezeCloudVoiceId?: string | null;
}

export interface SavedClonedVoice {
  id: string;
  projectId: string;
  name: string;
  sceneLabel: string;
  refAssetId: string;
  refText: string;
  refAudioUrl: string | null;
  auditionAssetId: string | null;
  auditionAudioUrl: string | null;
  avatarProfileId: string | null;
  breezeCloudVoiceId?: string | null;
  sceneRefs?: SavedVoiceSceneRef[];
  createdAt: string;
}

export async function listSavedVoices(projectId = 'proj_default') {
  return jsonFetch<{ voices: SavedClonedVoice[] }>(
    `/api/kaikou/voices?projectId=${encodeURIComponent(projectId)}`,
  );
}

export async function saveClonedVoice(payload: {
  projectId: string;
  name: string;
  sceneLabel: string;
  refAssetId: string;
  refText: string;
  auditionAssetId?: string | null;
  avatarProfileId?: string | null;
  breezeCloudVoiceId?: string | null;
  discardCloudVoiceIds?: string[];
  sceneRefs?: Array<{
    sceneKey: string;
    label: string;
    refAssetId: string;
    refText: string;
    auditionAssetId?: string | null;
    breezeCloudVoiceId?: string | null;
  }>;
}) {
  return jsonFetch<{
    voice: SavedClonedVoice;
    updatedProfile: AvatarProfileRecord | null;
    discardedCloudVoiceIds?: string[];
  }>('/api/kaikou/voices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function syncSavedVoiceToBreezeCloud(
  voiceId: string,
  languageCode = 'zh',
) {
  return jsonFetch<{
    synced: boolean;
    breezeCloudVoiceId: string;
    cloudVoice: BreezeCloudVoice;
  }>(`/api/kaikou/voices/${encodeURIComponent(voiceId)}/sync-cloud`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ languageCode }),
  });
}

export async function deleteSavedVoice(voiceId: string, deleteCloud = false) {
  const qs = deleteCloud ? '?deleteCloud=true' : '';
  return jsonFetch<{ deleted: boolean; cloudDeleted?: boolean }>(
    `/api/kaikou/voices/${encodeURIComponent(voiceId)}${qs}`,
    { method: 'DELETE' },
  );
}

export async function exportSavedVoice(
  voiceId: string,
  voiceName: string,
  format: 'zip' | 'wav' = 'zip',
): Promise<void> {
  const token = getLocalAuthToken();
  const headers: Record<string, string> = {};
  if (token) headers['x-workbench-token'] = token;
  const resp = await fetch(
    `/api/kaikou/voices/${encodeURIComponent(voiceId)}/export?format=${format}`,
    { headers },
  );
  if (!resp.ok) {
    let msg = `导出音色失败 (HTTP ${resp.status})`;
    try {
      const data = (await resp.json()) as { error?: string };
      if (data.error) msg = data.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  const blob = await resp.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeName = voiceName.replace(/[\\/:*?"<>|]+/g, '_').trim() || voiceId;
  a.href = url;
  a.download = format === 'wav' ? `${safeName}.wav` : `${safeName}.dhvoice.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function importSavedVoicePack(projectId: string, file: File) {
  const token = getLocalAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/zip',
  };
  if (token) headers['x-workbench-token'] = token;
  const resp = await fetch(
    `/api/kaikou/voices/import?projectId=${encodeURIComponent(projectId)}`,
    {
      method: 'POST',
      headers,
      body: file,
    },
  );
  const data = (await resp.json().catch(() => ({}))) as {
    voice?: SavedClonedVoice;
    error?: string;
  };
  if (!resp.ok || !data.voice) {
    throw new Error(data.error || `导入音色包失败 (HTTP ${resp.status})`);
  }
  return data.voice;
}

// Breeze Cloud API client helpers (HeyGen parity + Voice Library / Design / Clone)

export async function getBreezeCloudStatus() {
  return jsonFetch<BreezeCloudStatusResponse>('/api/breeze-cloud/status');
}

export async function updateBreezeCloudConfig(payload: BreezeCloudConfigUpdateRequest) {
  const normalized: BreezeCloudConfigUpdateRequest = {
    ...(payload.apiKey !== undefined && payload.apiKey.trim()
      ? { apiKey: payload.apiKey.trim() }
      : {}),
    ...(payload.baseUrl !== undefined ? { baseUrl: payload.baseUrl.trim() } : {}),
    ...(payload.defaultModel !== undefined ? { defaultModel: payload.defaultModel } : {}),
    ...(payload.defaultVoiceId !== undefined
      ? { defaultVoiceId: payload.defaultVoiceId.trim() }
      : {}),
    ...(payload.verify !== undefined ? { verify: payload.verify } : {}),
  };
  return jsonFetch<BreezeCloudConfigUpdateResponse>('/api/breeze-cloud/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(normalized),
  });
}

export async function verifyBreezeCloudConfig(payload: BreezeCloudVerifyRequest = {}) {
  const normalized: BreezeCloudVerifyRequest = {
    ...(payload.apiKey !== undefined && payload.apiKey.trim()
      ? { apiKey: payload.apiKey.trim() }
      : {}),
    ...(payload.baseUrl !== undefined && payload.baseUrl.trim()
      ? { baseUrl: payload.baseUrl.trim() }
      : {}),
  };
  return jsonFetch<BreezeCloudStatusResponse>('/api/breeze-cloud/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(normalized),
  });
}

export async function deleteBreezeCloudConfig() {
  return jsonFetch<BreezeCloudConfigDeleteResponse>('/api/breeze-cloud/config', {
    method: 'DELETE',
  });
}

export async function getBreezeCloudPreflight(params?: {
  text?: string;
  modelId?: BreezeCloudModelId;
}) {
  const sp = new URLSearchParams();
  if (params?.text) sp.set('text', params.text);
  if (params?.modelId) sp.set('modelId', params.modelId);
  const qs = sp.toString();
  return jsonFetch<BreezeCloudPreflightResponse>(
    `/api/breeze-cloud/preflight${qs ? `?${qs}` : ''}`,
  );
}

export async function listBreezeCloudVoices(params?: {
  search?: string;
  languageCode?: string;
  primaryCategoryCode?: string;
  gender?: string;
  accent?: string;
  voiceType?: 'all' | 'default' | 'personal';
  sort?: string;
  sortDirection?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
  favoritesOnly?: boolean;
  refresh?: boolean;
}) {
  const sp = new URLSearchParams();
  if (params?.search) sp.set('search', params.search);
  if (params?.languageCode) sp.set('languageCode', params.languageCode);
  if (params?.primaryCategoryCode) sp.set('primaryCategoryCode', params.primaryCategoryCode);
  if (params?.gender) sp.set('gender', params.gender);
  if (params?.accent) sp.set('accent', params.accent);
  if (params?.voiceType) sp.set('voiceType', params.voiceType);
  if (params?.sort) sp.set('sort', params.sort);
  if (params?.sortDirection) sp.set('sortDirection', params.sortDirection);
  if (params?.page) sp.set('page', String(params.page));
  if (params?.pageSize) sp.set('pageSize', String(params.pageSize));
  if (params?.favoritesOnly) sp.set('favoritesOnly', 'true');
  if (params?.refresh) sp.set('refresh', 'true');
  const qs = sp.toString();
  return jsonFetch<BreezeCloudVoiceListResponse>(
    `/api/breeze-cloud/voices${qs ? `?${qs}` : ''}`,
  );
}

export async function createBreezeCloudDesignPreview(payload: {
  voiceDescription: string;
  text?: string;
  modelId?: BreezeCloudModelId;
  languageCode?: string;
  guidanceScale?: number;
  previewCount?: number;
}) {
  return jsonFetch<BreezeCloudDesignPreviewResponse>(
    '/api/breeze-cloud/voices/design-preview',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
}

export async function createBreezeCloudClonePreview(payload: {
  projectId: string;
  assetId: string;
  name?: string;
  description?: string;
  referenceLanguageCode?: 'zh';
  removeBackgroundNoise?: boolean;
}) {
  return jsonFetch<BreezeCloudClonePreviewResponse>(
    '/api/breeze-cloud/voices/clone-preview',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
}

export async function saveBreezeCloudVoice(payload: {
  generatedVoiceId: string;
  voiceName: string;
  voiceDescription?: string;
  languageCode?: string;
  gender?: 'male' | 'female' | 'neutral' | null;
  age?: 'child' | 'young' | 'middle_aged' | 'old' | null;
  tone?: string[];
  accent?: string | null;
  tags?: string[];
}) {
  return jsonFetch<{ voice: BreezeCloudVoice }>('/api/breeze-cloud/voices/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function deleteBreezeCloudVoice(voiceId: string) {
  return jsonFetch<{ deleted: boolean }>(
    `/api/breeze-cloud/voices/${encodeURIComponent(voiceId)}`,
    { method: 'DELETE' },
  );
}
