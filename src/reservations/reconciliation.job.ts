import { Injectable, Logger } from '@nestjs/common';
import { Actors } from '../common/actors';
import { DatabaseService } from '../database/database.service';
import { RefundService } from '../payments/refund.service';
import { PaidPaymentHandler } from './paid-payment.handler';

/** A paid payment younger than this is probably still on its way through the outbox. */
export const RECONCILIATION_GRACE_SECONDS = 60;

export interface ReconciliationSummary {
  paidNotConfirmed: number;
  refundsRetried: number;
}

/**
 * Safety net for anything the event flow missed.
 * - Paid payments whose reservation is not confirmed: re-run the paid-payment
 *   handling (confirm, recover, or refund), and log what was found.
 * - Payments stuck in refund_required (the provider refund call failed): retry.
 *
 * This job reads across the payments and reservations tables on purpose; that
 * cross-check is its whole job. It writes only through the same services as
 * the normal flow.
 */
@Injectable()
export class ReconciliationJob {
  private readonly logger = new Logger(ReconciliationJob.name);
  private running = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly paidHandler: PaidPaymentHandler,
    private readonly refunds: RefundService,
  ) {}

  async runOnce(): Promise<ReconciliationSummary> {
    const summary: ReconciliationSummary = { paidNotConfirmed: 0, refundsRetried: 0 };
    if (this.running) {
      return summary;
    }
    this.running = true;
    try {
      const paid = await this.db.query<{ payment_id: string; reservation_status: string }>(
        `SELECT p.id AS payment_id, r.status AS reservation_status
         FROM payments p
         JOIN reservations r ON r.id = p.reservation_id
         WHERE p.status = 'paid' AND r.status <> 'confirmed'
           AND p.updated_at < now() - make_interval(secs => $1)`,
        [RECONCILIATION_GRACE_SECONDS],
      );
      for (const row of paid) {
        summary.paidNotConfirmed++;
        const outcome = await this.paidHandler.handle(row.payment_id, Actors.reconciliation);
        this.logger.warn(
          `Paid payment ${row.payment_id} had reservation ${row.reservation_status}; outcome: ${outcome}`,
        );
      }

      const stuck = await this.db.query<{ id: string }>(
        `SELECT id FROM payments WHERE status = 'refund_required'`,
      );
      for (const row of stuck) {
        summary.refundsRetried++;
        await this.refunds.completeRefund(row.id, Actors.reconciliation);
      }
      return summary;
    } finally {
      this.running = false;
    }
  }
}
