export type PaymentStatus =
  'pending' | 'paid' | 'failed' | 'expired' | 'refund_required' | 'refunded';

export interface PaymentRow {
  id: string;
  reservation_id: string;
  amount: string;
  currency: string;
  status: PaymentStatus;
  idempotency_key: string;
  provider_payment_id: string | null;
  expires_at: Date;
  created_at: Date;
}

export const PAYMENT_COLUMNS = `id, reservation_id, amount, currency, status, idempotency_key,
  provider_payment_id, expires_at, created_at`;
