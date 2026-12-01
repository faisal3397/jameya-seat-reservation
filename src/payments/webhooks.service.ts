import { Injectable, Logger } from '@nestjs/common';
import { PoolClient } from 'pg';
import { Actors } from '../common/actors';
import { DatabaseService } from '../database/database.service';
import { PaymentWebhookDto } from './dto/payment-webhook.dto';
import { PaymentStatusService } from './payment-status.service';
import { PaymentStatus } from './payment.row';

export type WebhookOutcome = 'applied' | 'duplicate' | 'ignored';

/**
 * Handles signed provider callbacks. Providers retry and may send the same
 * event several times, possibly at the same moment. The rules:
 * - Every signed callback is logged in payment_webhook_events with its outcome.
 * - The payment row is locked first, so callbacks for one payment are handled
 *   one after another.
 * - A status is applied only if the payment is still pending (status guard in
 *   PaymentStatusService). Anything else changes nothing and returns 200, so the
 *   provider stops retrying.
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly paymentStatus: PaymentStatusService,
  ) {}

  async handlePaymentWebhook(
    dto: PaymentWebhookDto,
    rawPayload: string,
  ): Promise<{ outcome: WebhookOutcome }> {
    const outcome = await this.db.withTransaction(async (client) => {
      const result = await this.apply(client, dto);
      await client.query(
        `INSERT INTO payment_webhook_events (provider_payment_id, provider_event_id, payload, outcome)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [dto.providerPaymentId, dto.eventId, rawPayload, result],
      );
      return result;
    });
    this.logger.log(
      `Webhook ${dto.eventId} for ${dto.providerPaymentId} (${dto.status}): ${outcome}`,
    );
    return { outcome };
  }

  private async apply(client: PoolClient, dto: PaymentWebhookDto): Promise<WebhookOutcome> {
    const locked = await client.query<{ id: string; status: PaymentStatus }>(
      `SELECT id, status FROM payments WHERE provider_payment_id = $1 FOR UPDATE`,
      [dto.providerPaymentId],
    );
    const payment = locked.rows[0];
    if (!payment) {
      // Unknown payment. The polling worker resolves our payments by our own
      // key, so nothing is lost if this was a callback that beat our write of
      // provider_payment_id.
      return 'ignored';
    }

    const seen = await client.query(
      `SELECT 1 FROM payment_webhook_events WHERE provider_event_id = $1 AND outcome = 'applied'`,
      [dto.eventId],
    );
    if ((seen.rowCount ?? 0) > 0) {
      return 'duplicate';
    }

    const result = await this.paymentStatus.applyProviderStatus(
      client,
      payment.id,
      dto.status,
      Actors.webhook,
      { providerEventId: dto.eventId },
    );
    if (result.changed) {
      return 'applied';
    }
    return payment.status === dto.status ? 'duplicate' : 'ignored';
  }
}
