import { Queryable } from '../database/database.service';

/**
 * Records that an event was handled. Call it first inside the consumer's
 * transaction: if it returns false, the event was already handled (or is being
 * handled right now by another delivery, in which case this insert waits for
 * that transaction and then returns false). Because the row commits together
 * with the effects, an event is applied exactly once even with at-least-once
 * delivery.
 */
export async function markEventProcessed(client: Queryable, eventId: string): Promise<boolean> {
  const result = await client.query(
    `INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING`,
    [eventId],
  );
  return (result.rowCount ?? 0) > 0;
}
