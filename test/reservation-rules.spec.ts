import { randomUUID } from 'crypto';
import {
  cancelReservation,
  countRows,
  createJameya,
  createUser,
  reservationStatus,
  reserve,
  seatStatus,
  startPayment,
} from './support/fixtures';
import { createTestApp, TestContext } from './support/test-app';

describe('Reservation rules', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(async () => {
    await ctx.reset();
  });

  describe('T03: idempotency', () => {
    it('replays the original result when the same key is sent twice in sequence', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const key = randomUUID();

      const first = await reserve(ctx, userId, seatIds[0], key).expect(201);
      const second = await reserve(ctx, userId, seatIds[0], key).expect(200);

      expect(second.body).toEqual(first.body);
      expect(first.body.status).toBe('active');
      expect(
        await countRows(ctx.db, 'SELECT 1 FROM reservations WHERE user_id = $1', [userId]),
      ).toBe(1);
    });

    it('creates exactly one reservation when the same key is sent concurrently', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const key = randomUUID();

      const responses = await Promise.all(
        Array.from({ length: 5 }, () => reserve(ctx, userId, seatIds[0], key)),
      );

      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([200, 200, 200, 200, 201]);
      const ids = new Set(responses.map((response) => response.body.reservationId));
      expect(ids.size).toBe(1);
      responses.forEach((response) => expect(response.body).toEqual(responses[0].body));
      expect(
        await countRows(ctx.db, 'SELECT 1 FROM reservations WHERE user_id = $1', [userId]),
      ).toBe(1);
    });

    it('requires the Idempotency-Key header', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const response = await fetch(`${ctx.server}/api/v1/seats/${seatIds[0]}/reservations`, {
        method: 'POST',
        headers: { 'x-user-id': userId },
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        'IDEMPOTENCY_KEY_REQUIRED',
      );
    });
  });

  it('T04: a user who already holds a seat cannot hold a second one -> USER_HAS_ACTIVE_HOLD', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);

    await reserve(ctx, userId, seatIds[0]).expect(201);
    const second = await reserve(ctx, userId, seatIds[1]).expect(409);

    expect(second.body.error.code).toBe('USER_HAS_ACTIVE_HOLD');
    expect(await seatStatus(ctx.db, seatIds[1])).toBe('available');
  });

  describe('T05: eligibility and KYC availability', () => {
    it('rejects a user whose KYC is not verified -> NOT_ELIGIBLE', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db, { kycStatus: 'pending' });

      const response = await reserve(ctx, userId, seatIds[11]).expect(403);
      expect(response.body.error.code).toBe('NOT_ELIGIBLE');
    });

    it('rejects a user whose risk tier is above the seat limit -> NOT_ELIGIBLE', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db, { riskTier: 'high' });

      // Seat 1 is an early payout seat, limited to low-risk users.
      const response = await reserve(ctx, userId, seatIds[0]).expect(403);
      expect(response.body.error.code).toBe('NOT_ELIGIBLE');
      // Seat 12 allows high risk.
      await reserve(ctx, userId, seatIds[11]).expect(201);
    });

    it('uses a cached answer younger than 5 minutes without calling KYC', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db, { checkedSecondsAgo: 60 });
      ctx.kyc.setUnavailable(true);

      await reserve(ctx, userId, seatIds[0]).expect(201);
      expect(ctx.kyc.callCount).toBe(0);
    });

    it('allows the reservation when KYC is down and the cached answer is younger than 24 hours', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db, { checkedSecondsAgo: 3600 });
      ctx.kyc.setUnavailable(true);

      await reserve(ctx, userId, seatIds[0]).expect(201);
      expect(ctx.kyc.callCount).toBe(1);
    });

    it('refuses with KYC_UNAVAILABLE when KYC is down and the cached answer is older than 24 hours', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const staleUser = await createUser(ctx.db, { checkedSecondsAgo: 25 * 3600 });
      const neverChecked = await createUser(ctx.db, { checkedSecondsAgo: null });
      ctx.kyc.setUnavailable(true);

      const stale = await reserve(ctx, staleUser, seatIds[0]).expect(503);
      expect(stale.body.error.code).toBe('KYC_UNAVAILABLE');
      const never = await reserve(ctx, neverChecked, seatIds[1]).expect(503);
      expect(never.body.error.code).toBe('KYC_UNAVAILABLE');
      expect(await countRows(ctx.db, 'SELECT 1 FROM reservations')).toBe(0);
    });

    it('treats a KYC call slower than the timeout as unavailable', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db, { checkedSecondsAgo: 25 * 3600 });
      ctx.kyc.setLatencyMs(ctx.config.kycTimeoutMs + 500);

      const response = await reserve(ctx, userId, seatIds[0]).expect(503);
      expect(response.body.error.code).toBe('KYC_UNAVAILABLE');
    });

    it('refreshes the cache from a live KYC answer when the cache is older than 5 minutes', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db, { checkedSecondsAgo: 600 });
      ctx.kyc.setResult(userId, { kycStatus: 'rejected', riskTier: 'low' });

      const response = await reserve(ctx, userId, seatIds[0]).expect(403);
      expect(response.body.error.code).toBe('NOT_ELIGIBLE');
      const user = await ctx.db.query('SELECT kyc_status FROM users WHERE id = $1', [userId]);
      expect(user.rows[0].kyc_status).toBe('rejected');
    });
  });

  describe('T16: cancel', () => {
    it('releases an unpaid hold and puts the seat back', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const reservation = await reserve(ctx, userId, seatIds[0]).expect(201);
      const reservationId = reservation.body.reservationId;

      const cancelled = await cancelReservation(ctx, userId, reservationId).expect(200);
      expect(cancelled.body.status).toBe('cancelled');
      expect(await seatStatus(ctx.db, seatIds[0])).toBe('available');

      const again = await cancelReservation(ctx, userId, reservationId).expect(409);
      expect(again.body.error.code).toBe('NOT_ACTIVE');

      // The user can hold a seat again, and so can others.
      const otherUser = await createUser(ctx.db);
      await reserve(ctx, otherUser, seatIds[0]).expect(201);
      await reserve(ctx, userId, seatIds[1]).expect(201);
    });

    it('refuses to cancel while a payment is pending -> PAYMENT_IN_PROGRESS', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const reservation = await reserve(ctx, userId, seatIds[0]).expect(201);
      const reservationId = reservation.body.reservationId;
      await startPayment(ctx, userId, reservationId).expect(201);

      const response = await cancelReservation(ctx, userId, reservationId).expect(409);
      expect(response.body.error.code).toBe('PAYMENT_IN_PROGRESS');
      expect(await reservationStatus(ctx.db, reservationId)).toBe('active');
      expect(await seatStatus(ctx.db, seatIds[0])).toBe('on_hold');
    });

    it('does not let another user cancel or read the reservation', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const owner = await createUser(ctx.db);
      const stranger = await createUser(ctx.db);
      const reservation = await reserve(ctx, owner, seatIds[0]).expect(201);

      const response = await cancelReservation(
        ctx,
        stranger,
        reservation.body.reservationId,
      ).expect(404);
      expect(response.body.error.code).toBe('RESERVATION_NOT_FOUND');
      expect(await reservationStatus(ctx.db, reservation.body.reservationId)).toBe('active');
    });
  });
});
