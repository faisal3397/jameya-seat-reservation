import request from 'supertest';
import { signWebhookBody } from '../src/payments/webhook-signature';
import {
  countRows,
  createJameya,
  createUser,
  expireHoldNow,
  paymentRow,
  postWebhook,
  reservationStatus,
  reserve,
  reserveAndStartPayment,
  seatStatus,
  sendProviderWebhook,
  setHoldRemaining,
  startPayment,
} from './support/fixtures';
import { createTestApp, TestContext } from './support/test-app';

describe('Payment flow', () => {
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

  it('T06: happy path: reserve -> start payment -> paid webhook -> reservation confirmed, seat taken', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);

    const reservation = await reserve(ctx, userId, seatIds[0]).expect(201);
    const reservationId = reservation.body.reservationId;

    const payment = await startPayment(ctx, userId, reservationId).expect(201);
    expect(payment.body.status).toBe('pending');
    expect(payment.body.checkoutUrl).toMatch(/^https:\/\//);
    // The payment session ends at least PAYMENT_SAFETY_MARGIN before the hold.
    const holdEndsAt = new Date(reservation.body.expiresAt).getTime();
    const paymentEndsAt = new Date(payment.body.expiresAt).getTime();
    expect(holdEndsAt - paymentEndsAt).toBeGreaterThanOrEqual(
      ctx.config.paymentSafetyMarginSeconds * 1000,
    );
    // Starting again returns the same pending payment.
    const again = await startPayment(ctx, userId, reservationId).expect(200);
    expect(again.body.paymentId).toBe(payment.body.paymentId);
    expect(again.body.checkoutUrl).toBe(payment.body.checkoutUrl);

    const { provider_payment_id: providerPaymentId } = await paymentRow(
      ctx.db,
      payment.body.paymentId,
    );
    ctx.gateway.setStatus(providerPaymentId, 'paid');
    const webhook = await sendProviderWebhook(ctx, providerPaymentId, 'paid').expect(200);
    expect(webhook.body.outcome).toBe('applied');

    await ctx.outboxDispatcher.runOnce();

    expect(await reservationStatus(ctx.db, reservationId)).toBe('confirmed');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('taken');
    const details = await request(ctx.server)
      .get(`/api/v1/reservations/${reservationId}`)
      .set('x-user-id', userId)
      .expect(200);
    expect(details.body.status).toBe('confirmed');
    expect(details.body.payment.status).toBe('paid');
    expect(ctx.gateway.refunds).toHaveLength(0);

    // Every state change left an audit row.
    const actions = await ctx.db.query<{ action: string }>(
      'SELECT action FROM audit_log ORDER BY created_at, action',
    );
    expect(actions.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        'reservation.active',
        'seat.on_hold',
        'payment.pending',
        'payment.paid',
        'reservation.confirmed',
        'seat.taken',
      ]),
    );
  });

  describe('T07: duplicate paid webhooks', () => {
    it('applies the same event once when it is sent three times in sequence', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const { reservationId, paymentId, providerPaymentId } = await reserveAndStartPayment(
        ctx,
        userId,
        seatIds[0],
      );

      const webhook = ctx.gateway.buildWebhook(providerPaymentId, 'paid');
      const outcomes: string[] = [];
      for (let i = 0; i < 3; i++) {
        const response = await postWebhook(ctx, webhook.body, webhook.signature).expect(200);
        outcomes.push(response.body.outcome);
      }
      expect(outcomes).toEqual(['applied', 'duplicate', 'duplicate']);

      expect(
        await countRows(
          ctx.db,
          'SELECT 1 FROM payment_webhook_events WHERE provider_event_id = $1',
          [webhook.eventId],
        ),
      ).toBe(3);
      expect(
        await countRows(ctx.db, 'SELECT 1 FROM outbox WHERE aggregate_id = $1', [paymentId]),
      ).toBe(1);

      await ctx.outboxDispatcher.runOnce();
      expect(await reservationStatus(ctx.db, reservationId)).toBe('confirmed');
    });

    it('applies the same event once when it is sent three times concurrently, and survives redelivery', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const { reservationId, paymentId, providerPaymentId } = await reserveAndStartPayment(
        ctx,
        userId,
        seatIds[0],
      );

      const webhook = ctx.gateway.buildWebhook(providerPaymentId, 'paid');
      const responses = await Promise.all(
        [1, 2, 3].map(() => postWebhook(ctx, webhook.body, webhook.signature)),
      );
      responses.forEach((response) => expect(response.status).toBe(200));
      const outcomes = responses.map((response) => response.body.outcome).sort();
      expect(outcomes).toEqual(['applied', 'duplicate', 'duplicate']);

      const logged = await ctx.db.query<{ outcome: string }>(
        'SELECT outcome FROM payment_webhook_events WHERE provider_event_id = $1 ORDER BY outcome',
        [webhook.eventId],
      );
      expect(logged.rows.map((row) => row.outcome)).toEqual(['applied', 'duplicate', 'duplicate']);
      expect(
        await countRows(ctx.db, 'SELECT 1 FROM outbox WHERE aggregate_id = $1', [paymentId]),
      ).toBe(1);

      await ctx.outboxDispatcher.runOnce();
      expect(await reservationStatus(ctx.db, reservationId)).toBe('confirmed');

      // At-least-once delivery: deliver the same outbox event again. The
      // consumer recognises it in processed_events and changes nothing.
      await ctx.db.query('UPDATE outbox SET published_at = NULL');
      const auditBefore = await countRows(ctx.db, 'SELECT 1 FROM audit_log');
      const redelivery = await ctx.outboxDispatcher.runOnce();
      expect(redelivery.delivered).toBe(1);
      expect(await countRows(ctx.db, 'SELECT 1 FROM audit_log')).toBe(auditBefore);
      expect(await countRows(ctx.db, 'SELECT 1 FROM processed_events')).toBe(1);
    });
  });

  it('T08: payment failed -> reservation failed, seat available again', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);
    const { reservationId, providerPaymentId } = await reserveAndStartPayment(
      ctx,
      userId,
      seatIds[0],
    );

    ctx.gateway.setStatus(providerPaymentId, 'failed');
    const webhook = await sendProviderWebhook(ctx, providerPaymentId, 'failed').expect(200);
    expect(webhook.body.outcome).toBe('applied');
    await ctx.outboxDispatcher.runOnce();

    expect(await reservationStatus(ctx.db, reservationId)).toBe('failed');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('available');

    // The seat is free for the next user.
    const otherUser = await createUser(ctx.db);
    await reserve(ctx, otherUser, seatIds[0]).expect(201);
  });

  describe('T11: starting a payment on an expired or nearly expired hold is refused', () => {
    it('refuses with NOT_ACTIVE when the hold has already been expired', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const reservation = await reserve(ctx, userId, seatIds[0]).expect(201);
      await expireHoldNow(ctx.db, reservation.body.reservationId);
      await ctx.expiryWorker.runOnce();

      const response = await startPayment(ctx, userId, reservation.body.reservationId).expect(409);
      expect(response.body.error.code).toBe('NOT_ACTIVE');
      expect(await countRows(ctx.db, 'SELECT 1 FROM payments')).toBe(0);
    });

    it('refuses with HOLD_EXPIRING when less than the minimum payment window would remain', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const reservation = await reserve(ctx, userId, seatIds[0]).expect(201);
      // 150 s left on the hold: the session would end 60 s before the hold,
      // leaving 90 s, which is below MIN_PAYMENT_WINDOW (120 s).
      await setHoldRemaining(ctx.db, reservation.body.reservationId, 150);

      const response = await startPayment(ctx, userId, reservation.body.reservationId).expect(409);
      expect(response.body.error.code).toBe('HOLD_EXPIRING');
      expect(await countRows(ctx.db, 'SELECT 1 FROM payments')).toBe(0);
      expect(ctx.gateway.createCallCount).toBe(0);
      expect(ctx.kyc.callCount).toBe(0);
    });

    it('refuses with HOLD_EXPIRING when the hold is past expires_at but not yet swept', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const reservation = await reserve(ctx, userId, seatIds[0]).expect(201);
      await expireHoldNow(ctx.db, reservation.body.reservationId);

      const response = await startPayment(ctx, userId, reservation.body.reservationId).expect(409);
      expect(response.body.error.code).toBe('HOLD_EXPIRING');
    });

    it('caps the payment session at hold expiry minus the safety margin', async () => {
      const { seatIds } = await createJameya(ctx.db);
      const userId = await createUser(ctx.db);
      const reservation = await reserve(ctx, userId, seatIds[0]).expect(201);
      // 300 s left: min(now + 480, now + 300 - 60) = now + 240.
      await setHoldRemaining(ctx.db, reservation.body.reservationId, 300);

      const payment = await startPayment(ctx, userId, reservation.body.reservationId).expect(201);
      const rows = await ctx.db.query<{ gap: number }>(
        `SELECT EXTRACT(EPOCH FROM r.expires_at - p.expires_at)::float8 AS gap
         FROM payments p JOIN reservations r ON r.id = p.reservation_id WHERE p.id = $1`,
        [payment.body.paymentId],
      );
      expect(rows.rows[0].gap).toBeCloseTo(60, 0);
    });
  });

  it('T14: webhook with a bad signature -> 401 and nothing changes', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);
    const { reservationId, paymentId, providerPaymentId } = await reserveAndStartPayment(
      ctx,
      userId,
      seatIds[0],
    );

    const webhook = ctx.gateway.buildWebhook(providerPaymentId, 'paid');
    const forged = await postWebhook(
      ctx,
      webhook.body,
      signWebhookBody(webhook.body, 'wrong-secret'),
    ).expect(401);
    expect(forged.body.error.code).toBe('INVALID_SIGNATURE');

    // A valid signature for a different body does not authorise this body.
    const tampered = webhook.body.replace('"paid"', '"failed"');
    await postWebhook(ctx, tampered, webhook.signature).expect(401);

    const unsigned = await request(ctx.server)
      .post('/api/v1/webhooks/payments')
      .set('content-type', 'application/json')
      .send(webhook.body)
      .expect(401);
    expect(unsigned.body.error.code).toBe('INVALID_SIGNATURE');

    expect((await paymentRow(ctx.db, paymentId)).status).toBe('pending');
    expect(await reservationStatus(ctx.db, reservationId)).toBe('active');
    expect(await countRows(ctx.db, 'SELECT 1 FROM payment_webhook_events')).toBe(0);
    expect(await countRows(ctx.db, 'SELECT 1 FROM outbox')).toBe(0);
  });

  it('T15: missing webhook -> the polling worker picks up the provider status', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);
    const { reservationId, paymentId, providerPaymentId } = await reserveAndStartPayment(
      ctx,
      userId,
      seatIds[0],
    );

    // The provider has the money but the webhook never arrives.
    ctx.gateway.setStatus(providerPaymentId, 'paid');

    // A brand-new payment is left alone; its webhook may still be on the way.
    expect((await ctx.pollingWorker.runOnce()).checked).toBe(0);

    await ctx.db.query(
      `UPDATE payments SET created_at = now() - interval '5 minutes' WHERE id = $1`,
      [paymentId],
    );
    expect((await ctx.pollingWorker.runOnce()).checked).toBe(1);
    expect((await paymentRow(ctx.db, paymentId)).status).toBe('paid');

    await ctx.outboxDispatcher.runOnce();
    expect(await reservationStatus(ctx.db, reservationId)).toBe('confirmed');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('taken');

    // A webhook arriving after polling already applied the status is a no-op.
    const late = await sendProviderWebhook(ctx, providerPaymentId, 'paid').expect(200);
    expect(late.body.outcome).toBe('duplicate');
  });

  it('keeps the payment pending and retryable when the provider create call fails', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);
    const reservation = await reserve(ctx, userId, seatIds[0]).expect(201);

    ctx.gateway.setFailCreate(true);
    const failed = await startPayment(ctx, userId, reservation.body.reservationId).expect(503);
    expect(failed.body.error.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');

    ctx.gateway.setFailCreate(false);
    const retried = await startPayment(ctx, userId, reservation.body.reservationId).expect(200);
    expect(retried.body.status).toBe('pending');
    expect(await countRows(ctx.db, 'SELECT 1 FROM payments')).toBe(1);
    const row = await paymentRow(ctx.db, retried.body.paymentId);
    expect(row.provider_payment_id).toMatch(/^pay_/);
  });
});
