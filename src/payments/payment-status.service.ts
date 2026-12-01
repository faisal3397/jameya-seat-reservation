import { Inject, Injectable, Logger } from '@nestjs/common';
import { PoolClient } from 'pg';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { OutboxService } from '../outbox/outbox.service';
import { PAYMENT_GATEWAY, PaymentGateway, ProviderPaymentStatus } from './gateway/payment-gateway';
import { FinalProviderStatus, PaymentEventType, PaymentResultPayload } from './payment-events';
import { PaymentsService } from './payments.service';
import { PaymentStatus } from './payment.row';

export interface ApplyResult {
  changed: boolean;
  /** Status of the payment after the call (unchanged if changed is false). */
  status?: PaymentStatus;
}

export type SyncResult = ProviderPaymentStatus | 'skipped';

/**
 * The one place where a provider result is applied to a payment. Webhooks, the
 * polling worker and the expiry worker all come through applyProviderStatus,
 * so they can race safely: the guarded UPDATE lets exactly one of them change
 * the row, and the others see zero rows affected and do nothing.
 */
@Injectable()
export class PaymentStatusService {
  private readonly logger = new Logger(PaymentStatusService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly payments: PaymentsService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  /**
   * Applies a final provider status inside the caller's transaction. If the
   * row changed, the outbox event is written in the same transaction, so the
   * reservation side is told about exactly the changes that committed.
   */
  async applyProviderStatus(
    client: PoolClient,
    paymentId: string,
    newStatus: FinalProviderStatus,
    actor: string,
    details: Record<string, unknown> = {},
  ): Promise<ApplyResult> {
    // Normal path: only a pending payment can move to a final status.
    let result = await client.query<{ id: string; reservation_id: string }>(
      `UPDATE payments SET status = $2, updated_at = now()
       WHERE id = $1 AND status = 'pending'
       RETURNING id, reservation_id`,
      [paymentId, newStatus],
    );
    let from: PaymentStatus = 'pending';

    // Late success: we already recorded failed/expired, but the provider now
    // says the money was taken. Ignoring that would leave a user charged with
    // nothing to show for it, so the payment becomes paid and the reservation
    // side decides whether the seat can still be confirmed or must be refunded.
    if (result.rowCount === 0 && newStatus === 'paid') {
      const current = await this.payments.findById(client, paymentId);
      if (current && (current.status === 'failed' || current.status === 'expired')) {
        result = await client.query(
          `UPDATE payments SET status = 'paid', updated_at = now()
           WHERE id = $1 AND status = $2
           RETURNING id, reservation_id`,
          [paymentId, current.status],
        );
        from = current.status;
      }
    }

    if (result.rowCount === 0) {
      return { changed: false };
    }

    const reservationId = result.rows[0].reservation_id;
    const payload: PaymentResultPayload = { paymentId, reservationId, status: newStatus };
    await this.outbox.enqueue(client, PaymentEventType[newStatus], paymentId, payload);
    await this.audit.record(client, {
      entityType: 'payment',
      entityId: paymentId,
      action: `payment.${newStatus}`,
      actor,
      details: { from, ...details },
    });
    return { changed: true, status: newStatus };
  }

  /**
   * Asks the provider for the current status of a pending payment and applies
   * it. Used when no webhook arrived (polling worker) and when a hold expired
   * while a payment was in flight (expiry worker).
   *
   * The provider call happens outside any transaction. Returns what the
   * provider said, so the caller can decide what to do with "still pending".
   */
  async syncWithProvider(paymentId: string, actor: string): Promise<SyncResult> {
    const rows = await this.db.query<{
      status: PaymentStatus;
      idempotency_key: string;
      session_ended: boolean;
    }>(
      // expires_at is compared with the database clock, the same clock that set it.
      `SELECT status, idempotency_key, expires_at < now() AS session_ended
       FROM payments WHERE id = $1`,
      [paymentId],
    );
    const payment = rows[0];
    if (!payment || payment.status !== 'pending') {
      return 'skipped';
    }

    const providerStatus = await this.gateway.getPaymentStatus(payment.idempotency_key);

    let statusToApply: FinalProviderStatus | undefined;
    if (providerStatus === 'paid' || providerStatus === 'failed' || providerStatus === 'expired') {
      statusToApply = providerStatus;
    } else if (providerStatus === 'not_found' && payment.session_ended) {
      // The provider never opened a session for this key (the create call
      // failed), and the session window has closed, so nobody can pay it now.
      statusToApply = 'expired';
    }

    if (statusToApply) {
      const target = statusToApply;
      await this.db.withTransaction((client) =>
        this.applyProviderStatus(client, paymentId, target, actor, { source: 'provider-sync' }),
      );
    } else {
      this.logger.log(`Payment ${paymentId} is still ${providerStatus} at the provider`);
    }
    return providerStatus;
  }
}
