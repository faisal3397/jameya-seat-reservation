import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  RawBodyRequest,
} from '@nestjs/common';
import { Request } from 'express';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { DomainError } from '../common/errors/domain-error';
import { ErrorCode } from '../common/errors/error-codes';
import { isValidWebhookSignature } from './webhook-signature';

export const SIGNATURE_HEADER = 'x-signature';

/**
 * Rejects callbacks whose x-signature is not the HMAC-SHA256 of the raw body
 * under WEBHOOK_SECRET. It runs before body validation, so an unsigned caller
 * learns nothing about the expected body shape.
 *
 * The signature is computed over the exact bytes received (the app is created
 * with rawBody: true), not over re-serialised JSON.
 *
 * Rejected callbacks go to the application log only. They are not written to
 * payment_webhook_events, so an unauthenticated caller cannot write to the
 * database.
 */
@Injectable()
export class WebhookSignatureGuard implements CanActivate {
  private readonly logger = new Logger(WebhookSignatureGuard.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RawBodyRequest<Request>>();
    const rawBody = request.rawBody ?? Buffer.alloc(0);
    const signature = request.header(SIGNATURE_HEADER);
    if (!isValidWebhookSignature(rawBody, signature, this.config.webhookSecret)) {
      this.logger.warn(`Rejected payment webhook with invalid signature from ${request.ip}`);
      throw new DomainError(ErrorCode.INVALID_SIGNATURE, 'Invalid webhook signature');
    }
    return true;
  }
}
