/**
 * Actor names written to audit_log and to created_by / updated_by for changes
 * made by the system rather than by a user. User actions use the user id.
 */
export const Actors = {
  expiryWorker: 'system:reservation-expiry-worker',
  paymentPolling: 'system:payment-polling-worker',
  paymentEvents: 'system:payment-events-consumer',
  reconciliation: 'system:reconciliation-job',
  webhook: 'provider:webhook',
} as const;
