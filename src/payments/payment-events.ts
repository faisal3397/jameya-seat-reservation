/** Outbox event types emitted by the payments module. */
export const PaymentEventType = {
  paid: 'payment.paid',
  failed: 'payment.failed',
  expired: 'payment.expired',
} as const;

export type FinalProviderStatus = 'paid' | 'failed' | 'expired';

export interface PaymentResultPayload {
  [key: string]: unknown;
  paymentId: string;
  reservationId: string;
  status: FinalProviderStatus;
}
