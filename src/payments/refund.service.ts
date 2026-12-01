import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { DatabaseService, Queryable } from '../database/database.service';
import { PAYMENT_GATEWAY, PaymentGateway } from './gateway/payment-gateway';
import { PaymentsService } from './payments.service';

/**
 * Refunds. This is an exception path: it exists only for a successful payment
 * that arrived after its seat was given to someone else. The reservation-side
 * paid-payment handler is the only caller that starts a refund
 * (markRefundRequired), and the reconciliation job only retries refunds that
 * were already marked.
 *
 * A refund is two steps so that no network call happens inside a transaction:
 *   1. paid -> refund_required, in the caller's transaction (durable intent)
 *   2. after commit: call the provider, then refund_required -> refunded
 * If step 2 fails, the payment stays refund_required and is retried.
 */
@Injectable()
export class RefundService {
  private readonly logger = new Logger(RefundService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly payments: PaymentsService,
    private readonly audit: AuditService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  async markRefundRequired(
    client: Queryable,
    paymentId: string,
    actor: string,
    reason: string,
  ): Promise<boolean> {
    const result = await client.query(
      `UPDATE payments SET status = 'refund_required', updated_at = now()
       WHERE id = $1 AND status = 'paid'`,
      [paymentId],
    );
    if (result.rowCount === 0) {
      return false;
    }
    await this.audit.record(client, {
      entityType: 'payment',
      entityId: paymentId,
      action: 'payment.refund_required',
      actor,
      details: { from: 'paid', reason },
    });
    return true;
  }

  async completeRefund(paymentId: string, actor: string): Promise<boolean> {
    const payment = await this.payments.findById(this.db.getPool(), paymentId);
    if (!payment || payment.status !== 'refund_required') {
      return false;
    }

    try {
      await this.gateway.refund({
        providerPaymentId: payment.provider_payment_id,
        idempotencyKey: `refund:${payment.idempotency_key}`,
        amount: payment.amount,
      });
    } catch (error) {
      this.logger.error(
        `ALERT refund call failed; payment ${paymentId} stays refund_required and will be retried: ${(error as Error).message}`,
      );
      return false;
    }

    return this.db.withTransaction(async (client) => {
      const result = await client.query(
        `UPDATE payments SET status = 'refunded', updated_at = now()
         WHERE id = $1 AND status = 'refund_required'`,
        [paymentId],
      );
      if (result.rowCount === 0) {
        return false;
      }
      await this.audit.record(client, {
        entityType: 'payment',
        entityId: paymentId,
        action: 'payment.refunded',
        actor,
        details: { from: 'refund_required', amount: payment.amount },
      });
      return true;
    });
  }
}
