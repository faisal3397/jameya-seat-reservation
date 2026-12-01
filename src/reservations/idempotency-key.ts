import { DomainError } from '../common/errors/domain-error';
import { ErrorCode } from '../common/errors/error-codes';

export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
const MAX_LENGTH = 255;

/**
 * The client generates one key per user intent ("reserve this seat") and
 * reuses it on every retry, so a retried or double-tapped request can never
 * create a second hold.
 */
export function requireIdempotencyKey(value: string | undefined): string {
  const key = value?.trim();
  if (!key || key.length > MAX_LENGTH) {
    throw new DomainError(
      ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
      `The Idempotency-Key header is required (1 to ${MAX_LENGTH} characters)`,
    );
  }
  return key;
}
