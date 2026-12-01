import { ParseUUIDPipe } from '@nestjs/common';
import { DomainError } from '../errors/domain-error';
import { ErrorCode } from '../errors/error-codes';

/**
 * Validates a uuid route parameter. A malformed id is reported as "not found"
 * with the given code, because an id that cannot exist identifies nothing.
 */
export function uuidParam(notFoundCode: ErrorCode): ParseUUIDPipe {
  return new ParseUUIDPipe({
    exceptionFactory: () => new DomainError(notFoundCode, 'Not found'),
  });
}
