import { createHmac, timingSafeEqual } from 'crypto';

/** HMAC-SHA256 of the raw request body, hex encoded. */
export function signWebhookBody(rawBody: Buffer | string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/**
 * Compares in constant time so the response time does not reveal how many
 * leading characters of a forged signature were correct.
 */
export function isValidWebhookSignature(
  rawBody: Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature) {
    return false;
  }
  const expected = Buffer.from(signWebhookBody(rawBody, secret), 'utf8');
  const received = Buffer.from(signature, 'utf8');
  return expected.length === received.length && timingSafeEqual(expected, received);
}
