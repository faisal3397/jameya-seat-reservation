/** Status of a payment as the provider sees it. */
export type ProviderPaymentStatus = 'pending' | 'paid' | 'failed' | 'expired' | 'not_found';

export interface CreatePaymentRequest {
  /** Our key. The provider must treat a repeated create with the same key as the same payment. */
  idempotencyKey: string;
  amount: string;
  currency: string;
  /** The provider must not accept payment for this session after this time. */
  expiresAt: Date;
}

export interface CreatePaymentResult {
  providerPaymentId: string;
  checkoutUrl: string;
}

export interface RefundRequest {
  providerPaymentId: string | null;
  /** Our key for the refund, so a retried refund is not paid out twice. */
  idempotencyKey: string;
  amount: string;
}

/**
 * The payment provider. All three calls are idempotent on our keys, which is
 * what makes retries safe.
 */
export interface PaymentGateway {
  createPayment(request: CreatePaymentRequest): Promise<CreatePaymentResult>;
  /** Looks a payment up by our idempotency key (the merchant reference). */
  getPaymentStatus(idempotencyKey: string): Promise<ProviderPaymentStatus>;
  refund(request: RefundRequest): Promise<void>;
}

/** Injection token for the PaymentGateway implementation. */
export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');
