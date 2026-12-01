/** PostgreSQL SQLSTATE codes the application reacts to. */
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_LOCK_NOT_AVAILABLE = '55P03';

interface PgError {
  code?: string;
  constraint?: string;
}

function asPgError(error: unknown): PgError | undefined {
  return typeof error === 'object' && error !== null ? (error as PgError) : undefined;
}

export function isLockNotAvailable(error: unknown): boolean {
  return asPgError(error)?.code === PG_LOCK_NOT_AVAILABLE;
}

/** True if the error is a unique violation on the named constraint or unique index. */
export function isUniqueViolation(error: unknown, constraint: string): boolean {
  const pgError = asPgError(error);
  return pgError?.code === PG_UNIQUE_VIOLATION && pgError.constraint === constraint;
}
