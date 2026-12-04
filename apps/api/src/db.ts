import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

const dbPath = path.join(config.dataDir, 'workbench.db');
export const db = new DatabaseSync(dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    width INTEGER,
    height INTEGER,
    duration_ms INTEGER,
    fps REAL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );

  CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    template_id TEXT NOT NULL,
    template_version TEXT NOT NULL,
    narration_asset_id TEXT,
    timeline_json TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(project_id, revision),
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );

  CREATE TABLE IF NOT EXISTS avatar_clip_cache (
    cache_key TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_job_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    stage TEXT,
    progress REAL NOT NULL DEFAULT 0,
    draft_revision INTEGER,
    idempotency_key TEXT,
    request_hash TEXT,
    payload_json TEXT,
    result_json TEXT,
    error_code TEXT,
    error_message TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    stall_reclaims INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_expires_at TEXT,
    worker_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );

  CREATE INDEX IF NOT EXISTS idx_jobs_project_type ON jobs(project_id, type);
  CREATE INDEX IF NOT EXISTS idx_jobs_idempotency ON jobs(project_id, type, idempotency_key);

  CREATE TABLE IF NOT EXISTS render_attempts (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    worker_id TEXT NOT NULL,
    lease_token TEXT NOT NULL,
    output_key TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    error_code TEXT,
    error_message TEXT,
    FOREIGN KEY (job_id) REFERENCES jobs(id)
  );

  CREATE TABLE IF NOT EXISTS provider_configs (
    provider TEXT PRIMARY KEY,
    api_key TEXT NOT NULL DEFAULT '',
    base_url TEXT NOT NULL DEFAULT '',
    default_model TEXT NOT NULL DEFAULT 'heygen-avatar-6-turbo',
    default_resolution TEXT NOT NULL DEFAULT '1080p',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS provider_jobs (
    cache_key TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_job_id TEXT NOT NULL,
    status TEXT NOT NULL,
    video_url TEXT,
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (provider, cache_key)
  );

  CREATE INDEX IF NOT EXISTS idx_provider_jobs_job_id ON provider_jobs(provider, provider_job_id);

  CREATE TABLE IF NOT EXISTS avatar_profiles (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    primary_image_asset_id TEXT NOT NULL,
    look_asset_ids_json TEXT NOT NULL DEFAULT '[]',
    voice_asset_id TEXT,
    voice_ref_text TEXT NOT NULL DEFAULT '',
    default_model TEXT NOT NULL DEFAULT 'heygen-avatar-6-turbo',
    default_resolution TEXT NOT NULL DEFAULT '1080p',
    motion_prompt TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',
    is_default INTEGER NOT NULL DEFAULT 0,
    heygen_asset_id TEXT,
    heygen_avatar_id TEXT,
    local_archive_dir TEXT NOT NULL DEFAULT '',
    quality_check_json TEXT,
    agent_logs_json TEXT NOT NULL DEFAULT '[]',
    last_configured_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );

  CREATE INDEX IF NOT EXISTS idx_avatar_profiles_project ON avatar_profiles(project_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS saved_voices (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    scene_label TEXT NOT NULL DEFAULT '',
    ref_asset_id TEXT NOT NULL,
    ref_text TEXT NOT NULL DEFAULT '',
    audition_asset_id TEXT,
    avatar_profile_id TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );

  CREATE INDEX IF NOT EXISTS idx_saved_voices_project ON saved_voices(project_id, created_at DESC);
`);

try {
  db.exec(`ALTER TABLE avatar_profiles ADD COLUMN voice_ref_text TEXT NOT NULL DEFAULT ''`);
} catch {
  // column already exists
}

try {
  db.exec(`ALTER TABLE saved_voices ADD COLUMN breeze_cloud_voice_id TEXT`);
} catch {
  // column already exists
}

try {
  db.exec(`ALTER TABLE saved_voices ADD COLUMN scene_refs_json TEXT NOT NULL DEFAULT '[]'`);
} catch {
  // column already exists
}

try {
  db.exec(`ALTER TABLE jobs ADD COLUMN stall_reclaims INTEGER NOT NULL DEFAULT 0`);
} catch {
  // column already exists
}

const existingDefault = db
  .prepare('SELECT id FROM projects WHERE id = ?')
  .get('proj_default');

if (!existingDefault) {
  db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(
    'proj_default',
    '默认数字人项目',
    new Date().toISOString(),
  );
}
