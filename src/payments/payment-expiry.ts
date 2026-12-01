export interface PaymentWindowConfig {
  paymentTimeoutSeconds: number;
  paymentSafetyMarginSeconds: number;
  minPaymentWindowSeconds: number;
}

export interface PaymentWindow {
  expiresAt: Date;
  /** False if the remaining window is shorter than MIN_PAYMENT_WINDOW_SECONDS. */
  isLongEnough: boolean;
}

/**
 * payment.expires_at = min(now + PAYMENT_TIMEOUT, hold.expires_at - PAYMENT_SAFETY_MARGIN)
 *
 * The payment session therefore always ends at least PAYMENT_SAFETY_MARGIN
 * before the hold does. The provider refuses to take money after the session
 * ends, so a user cannot complete a payment after their hold has run out.
 * If what remains is shorter than MIN_PAYMENT_WINDOW, starting a payment is
 * pointless (the user cannot finish in time) and it is refused.
 *
 * `now` is the database clock, the same clock that set the hold's expires_at.
 */
export function computePaymentWindow(
  now: Date,
  holdExpiresAt: Date,
  config: PaymentWindowConfig,
): PaymentWindow {
  const byTimeout = now.getTime() + config.paymentTimeoutSeconds * 1000;
  const byHold = holdExpiresAt.getTime() - config.paymentSafetyMarginSeconds * 1000;
  const expiresAt = new Date(Math.min(byTimeout, byHold));
  const remainingMs = expiresAt.getTime() - now.getTime();
  return { expiresAt, isLongEnough: remainingMs >= config.minPaymentWindowSeconds * 1000 };
}
