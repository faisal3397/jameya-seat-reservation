import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { isUUID } from 'class-validator';
import { DomainError } from '../errors/domain-error';
import { ErrorCode } from '../errors/error-codes';

export const USER_ID_HEADER = 'x-user-id';

/** The request property where the authenticated user id is stored. */
export interface AuthenticatedRequest extends Request {
  userId: string;
}

/**
 * Authentication stub. It reads the user id from the x-user-id header.
 *
 * In production this guard is replaced by one that verifies a login token and
 * takes the user id from its claims. Either way the user id comes only from
 * the authenticated identity and is never accepted from the request body, so a
 * caller cannot act on behalf of another user.
 */
@Injectable()
export class UserIdGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const userId = request.header(USER_ID_HEADER);
    if (!userId || !isUUID(userId)) {
      throw new DomainError(
        ErrorCode.UNAUTHENTICATED,
        `Missing or invalid ${USER_ID_HEADER} header`,
      );
    }
    request.userId = userId;
    return true;
  }
}
