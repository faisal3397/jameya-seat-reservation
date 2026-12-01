import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { OutboxEvent, OutboxEventHandler } from './outbox-event';

interface OutboxRow {
  id: string;
  event_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
}

export interface DispatchSummary {
  delivered: number;
  failed: number;
}

const BATCH_SIZE = 100;

/**
 * Delivers unpublished outbox rows to the in-process handlers, in creation order.
 *
 * Semantics are at-least-once: a row is marked published only after its
 * handler succeeded. If the handler throws, or the process dies between the
 * handler and the update, the row is delivered again on a later run. Handlers
 * must therefore be idempotent (the reservation-side consumer uses
 * processed_events for that).
 *
 * No lock is taken on outbox rows. Two dispatchers running at once may deliver
 * the same row twice, which the idempotent consumer absorbs. This also means no
 * transaction stays open while a handler runs, and a handler may call the
 * network (a refund) after its own transaction.
 *
 * In production this class publishes to RabbitMQ instead of calling handlers
 * directly; the outbox table and the consumer stay the same.
 */
@Injectable()
export class OutboxDispatcher {
  private readonly logger = new Logger(OutboxDispatcher.name);
  private readonly handlers = new Map<string, OutboxEventHandler>();
  private running = false;

  constructor(private readonly db: DatabaseService) {}

  registerHandler(eventType: string, handler: OutboxEventHandler): void {
    this.handlers.set(eventType, handler);
  }

  async runOnce(): Promise<DispatchSummary> {
    // The interval timer can fire again before a slow run has finished.
    if (this.running) {
      return { delivered: 0, failed: 0 };
    }
    this.running = true;
    try {
      return await this.dispatchBatch();
    } finally {
      this.running = false;
    }
  }

  private async dispatchBatch(): Promise<DispatchSummary> {
    const rows = await this.db.query<OutboxRow>(
      `SELECT id, event_type, aggregate_id, payload
       FROM outbox WHERE published_at IS NULL
       ORDER BY created_at, id
       LIMIT $1`,
      [BATCH_SIZE],
    );

    const summary: DispatchSummary = { delivered: 0, failed: 0 };
    for (const row of rows) {
      const handler = this.handlers.get(row.event_type);
      if (!handler) {
        this.logger.warn(`No handler for outbox event type ${row.event_type}; leaving ${row.id}`);
        summary.failed++;
        continue;
      }
      const event: OutboxEvent = {
        id: row.id,
        eventType: row.event_type,
        aggregateId: row.aggregate_id,
        payload: row.payload,
      };
      try {
        await handler(event);
        await this.db.query(
          'UPDATE outbox SET published_at = now(), updated_at = now() WHERE id = $1',
          [row.id],
        );
        summary.delivered++;
      } catch (error) {
        // Left unpublished; the next run retries it.
        this.logger.error(`Delivery of outbox event ${row.id} failed: ${(error as Error).message}`);
        summary.failed++;
      }
    }
    return summary;
  }
}
