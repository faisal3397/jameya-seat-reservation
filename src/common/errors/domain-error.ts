import { ErrorCode } from './error-codes';

/**
 * An expected business error. Services throw it; the exception filter maps the
 * code to an HTTP status and the standard error body. Services never deal with
 * HTTP status codes themselves.
 */
export class DomainError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}
