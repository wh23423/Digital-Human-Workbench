export class PublicApiError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PublicApiError';
    this.code = code;
  }
}

const SQLITE_LEAK =
  /datatype mismatch|SQLITE_|no such table|no such column|constraint failed|database is locked|unrecognized token|syntax error|FOREIGN KEY|ON CONFLICT/i;

export function isSqliteLeak(value: string): boolean {
  return SQLITE_LEAK.test(value);
}

/** User-facing form of an unknown failure. SQLite text stays in the log. */
export function toPublicError(err: unknown): { code: string; error: string } {
  if (err instanceof PublicApiError) {
    return { code: err.code, error: err.message };
  }
  const raw = err instanceof Error ? err.message : String(err);
  const errCode =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  if (isSqliteLeak(raw) || isSqliteLeak(errCode) || errCode === 'ERR_SQLITE_ERROR') {
    console.error('[db] 数据库操作失败:', raw);
    return { code: 'DATABASE_ERROR', error: '数据操作失败，请稍后重试。' };
  }
  return { code: 'INTERNAL_ERROR', error: raw };
}
