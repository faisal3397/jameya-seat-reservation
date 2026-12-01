export interface OutboxEvent<TPayload = Record<string, unknown>> {
  /** Unique event id. The consumer records it in processed_events to drop duplicates. */
  id: string;
  eventType: string;
  aggregateId: string;
  payload: TPayload;
}

export type OutboxEventHandler = (event: OutboxEvent) => Promise<void>;
