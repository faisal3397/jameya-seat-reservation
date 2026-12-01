import { Injectable, Logger } from '@nestjs/common';
import { Actors } from '../common/actors';
import { DatabaseService } from '../database/database.service';
import { PaymentStatusService } from './payment-status.service';

/** A pending payment younger than this is left alone; its webhook is probably on the way. */
export const POLL_MIN_AGE_SECONDS = 30;
const BATCH_SIZE = 100;

export interface PollingSummary {
  checked: number;
}

/**
 * Covers webhooks that never arrive: for pending payments older than
 * POLL_MIN_AGE_SECONDS, ask the provider and apply what it says through the
 * same guarded path as a webhook.
 */
@Injectable()
export class PaymentPollingWorker {
  private readonly logger = new Logger(PaymentPollingWorker.name);
  private running = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly paymentStatus: PaymentStatusService,
  ) {}

  async runOnce(): Promise<PollingSummary> {
    if (this.running) {
      return { checked: 0 };
    }
    this.running = true;
    try {
      const rows = await this.db.query<{ id: string }>(
        `SELECT id FROM payments
         WHERE status = 'pending' AND created_at < now() - make_interval(secs => $1)
         ORDER BY created_at
         LIMIT $2`,
        [POLL_MIN_AGE_SECONDS, BATCH_SIZE],
      );
      for (const row of rows) {
        try {
          await this.paymentStatus.syncWithProvider(row.id, Actors.paymentPolling);
        } catch (error) {
          this.logger.error(`Polling payment ${row.id} failed: ${(error as Error).message}`);
        }
      }
      return { checked: rows.length };
    } finally {
      this.running = false;
    }
  }
}
