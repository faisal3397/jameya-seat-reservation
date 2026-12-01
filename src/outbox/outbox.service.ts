import { Injectable } from '@nestjs/common';
import { Queryable } from '../database/database.service';

/**
 * Writes events to the outbox table. The caller passes its transaction client,
 * so the event exists if and only if the state change it describes committed.
 * This is what makes "update the payment, then tell the reservation side"
 * reliable without a distributed transaction.
 */
@Injectable()
export class OutboxService {
  async enqueue(
    client: Queryable,
    eventType: string,
    aggregateId: string,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const result = await client.query<{ id: string }>(
      `INSERT INTO outbox (event_type, aggregate_id, payload) VALUES ($1, $2, $3) RETURNING id`,
      [eventType, aggregateId, payload],
    );
    return result.rows[0].id;
  }
}
