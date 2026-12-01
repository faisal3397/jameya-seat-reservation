import { randomUUID } from 'crypto';
import { Agent } from 'http';
import { Pool } from 'pg';
import request from 'supertest';
import { seedSeatJoiningFee, seedSeatMaxRiskTier } from '../../src/database/seed-data';
import { KycStatus, RiskTier } from '../../src/kyc/kyc-client';
import { TestContext } from './test-app';

export interface UserOptions {
  kycStatus?: KycStatus;
  riskTier?: RiskTier;
  /** Age of the cached KYC answer in seconds; null means KYC was never called. Default 0 (fresh). */
  checkedSecondsAgo?: number | null;
}

export async function createUser(db: Pool, options: UserOptions = {}): Promise<string> {
  const checkedSecondsAgo = options.checkedSecondsAgo === undefined ? 0 : options.checkedSecondsAgo;
  const rows = await db.query<{ id: string }>(
    `INSERT INTO users (name, kyc_status, risk_tier, eligibility_checked_at)
     VALUES ('test user', $1, $2, CASE WHEN $3::int IS NULL THEN NULL
                                      ELSE now() - make_interval(secs => $3::int) END)
     RETURNING id`,
    [options.kycStatus ?? 'verified', options.riskTier ?? 'low', checkedSecondsAgo],
  );
  return rows.rows[0].id;
}

/** Inserts many verified, low-risk users with a fresh KYC cache. */
export async function createUsers(db: Pool, count: number): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    `INSERT INTO users (name, kyc_status, risk_tier, eligibility_checked_at)
     SELECT 'load user ' || n, 'verified', 'low', now() FROM generate_series(1, $1) AS n
     RETURNING id`,
    [count],
  );
  return rows.rows.map((row) => row.id);
}

export async function createJameya(
  db: Pool,
  seatCount = 12,
): Promise<{ jameyaId: string; seatIds: string[] }> {
  const jameya = await db.query<{ id: string }>(
    `INSERT INTO jameyas (name, monthly_amount, duration_months) VALUES ('Test Jameya', 1000, $1)
     RETURNING id`,
    [seatCount],
  );
  const jameyaId = jameya.rows[0].id;
  const seatIds: string[] = [];
  for (let seatNumber = 1; seatNumber <= seatCount; seatNumber++) {
    const seat = await db.query<{ id: string }>(
      `INSERT INTO seats (jameya_id, seat_number, payout_month, joining_fee, max_risk_tier)
       VALUES ($1, $2, (date_trunc('month', now()) + make_interval(months => $2))::date, $3, $4)
       RETURNING id`,
      [jameyaId, seatNumber, seedSeatJoiningFee(seatNumber), seedSeatMaxRiskTier(seatNumber)],
    );
    seatIds.push(seat.rows[0].id);
  }
  return { jameyaId, seatIds };
}

// ---- HTTP helpers ----

export function reserve(
  ctx: TestContext,
  userId: string,
  seatId: string,
  key = randomUUID(),
  agent?: Agent,
) {
  const req = request(ctx.server)
    .post(`/api/v1/seats/${seatId}/reservations`)
    .set('x-user-id', userId)
    .set('Idempotency-Key', key);
  // An optional shared agent lets a test reuse a bounded set of connections.
  return agent ? req.agent(agent) : req;
}

export function startPayment(ctx: TestContext, userId: string, reservationId: string) {
  return request(ctx.server)
    .post(`/api/v1/reservations/${reservationId}/payments`)
    .set('x-user-id', userId);
}

export function cancelReservation(ctx: TestContext, userId: string, reservationId: string) {
  return request(ctx.server)
    .delete(`/api/v1/reservations/${reservationId}`)
    .set('x-user-id', userId);
}

export function postWebhook(ctx: TestContext, body: string, signature: string) {
  return request(ctx.server)
    .post('/api/v1/webhooks/payments')
    .set('content-type', 'application/json')
    .set('x-signature', signature)
    .send(body);
}

/** Sends a correctly signed webhook built by the mock provider. */
export function sendProviderWebhook(
  ctx: TestContext,
  providerPaymentId: string,
  status: 'paid' | 'failed' | 'expired',
  eventId?: string,
) {
  const webhook = ctx.gateway.buildWebhook(providerPaymentId, status, eventId);
  return postWebhook(ctx, webhook.body, webhook.signature);
}

// ---- Database helpers ----

export async function seatStatus(db: Pool, seatId: string): Promise<string> {
  const rows = await db.query<{ status: string }>('SELECT status FROM seats WHERE id = $1', [
    seatId,
  ]);
  return rows.rows[0].status;
}

export async function reservationStatus(db: Pool, reservationId: string): Promise<string> {
  const rows = await db.query<{ status: string }>('SELECT status FROM reservations WHERE id = $1', [
    reservationId,
  ]);
  return rows.rows[0].status;
}

export async function paymentRow(
  db: Pool,
  paymentId: string,
): Promise<{ status: string; provider_payment_id: string; idempotency_key: string }> {
  const rows = await db.query('SELECT * FROM payments WHERE id = $1', [paymentId]);
  return rows.rows[0];
}

/** Moves a hold's expiry into the past, so the expiry worker treats it as ended. */
export async function expireHoldNow(db: Pool, reservationId: string): Promise<void> {
  await db.query(`UPDATE reservations SET expires_at = now() - interval '1 second' WHERE id = $1`, [
    reservationId,
  ]);
}

/** Sets how long a hold has left, in seconds from now. */
export async function setHoldRemaining(
  db: Pool,
  reservationId: string,
  seconds: number,
): Promise<void> {
  await db.query(
    `UPDATE reservations SET expires_at = now() + make_interval(secs => $2) WHERE id = $1`,
    [reservationId, seconds],
  );
}

export async function countRows(db: Pool, sql: string, params: unknown[] = []): Promise<number> {
  const rows = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM (${sql}) AS q`,
    params,
  );
  return rows.rows[0].count;
}

/**
 * Reserves a seat and starts payment for it, returning the ids a payment test needs.
 */
export async function reserveAndStartPayment(ctx: TestContext, userId: string, seatId: string) {
  const reservation = await reserve(ctx, userId, seatId).expect(201);
  const reservationId = reservation.body.reservationId as string;
  const payment = await startPayment(ctx, userId, reservationId).expect(201);
  const paymentId = payment.body.paymentId as string;
  const row = await paymentRow(ctx.db, paymentId);
  return { reservationId, paymentId, providerPaymentId: row.provider_payment_id };
}
