import { Logger } from '@nestjs/common';
import {
  countRows,
  createJameya,
  createUser,
  expireHoldNow,
  paymentRow,
  reservationStatus,
  reserve,
  reserveAndStartPayment,
  seatStatus,
  sendProviderWebhook,
} from './support/fixtures';
import { createTestApp, TestContext } from './support/test-app';

describe('Hold expiry and late payments', () => {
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

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('T09: hold expires with no payment -> the expiry worker releases the seat', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);
    const reservation = await reserve(ctx, userId, seatIds[0]).expect(201);
    const reservationId = reservation.body.reservationId;

    // Not expired yet: nothing happens.
    expect((await ctx.expiryWorker.runOnce()).expired).toBe(0);
    expect(await reservationStatus(ctx.db, reservationId)).toBe('active');

    await expireHoldNow(ctx.db, reservationId);
    const summary = await ctx.expiryWorker.runOnce();

    expect(summary.expired).toBe(1);
    expect(await reservationStatus(ctx.db, reservationId)).toBe('expired');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('available');

    // The seat can be taken again, and the user is free to hold another seat.
    const otherUser = await createUser(ctx.db);
    await reserve(ctx, otherUser, seatIds[0]).expect(201);
    await reserve(ctx, userId, seatIds[1]).expect(201);
  });

  it('T10: hold expires while the payment is still pending at the provider -> seat stays held, later paid confirms it', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);
    const { reservationId, paymentId, providerPaymentId } = await reserveAndStartPayment(
      ctx,
      userId,
      seatIds[0],
    );

    await expireHoldNow(ctx.db, reservationId);
    const summary = await ctx.expiryWorker.runOnce();

    expect(summary.expired).toBe(0);
    expect(summary.checkedWithProvider).toBe(1);
    expect(summary.stillPendingAtProvider).toBe(1);
    expect(await reservationStatus(ctx.db, reservationId)).toBe('active');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('on_hold');
    expect((await paymentRow(ctx.db, paymentId)).status).toBe('pending');

    // Nobody else can take the seat in the meantime.
    const otherUser = await createUser(ctx.db);
    const blocked = await reserve(ctx, otherUser, seatIds[0]).expect(409);
    expect(blocked.body.error.code).toBe('SEAT_TAKEN');

    // The provider later reports success.
    ctx.gateway.setStatus(providerPaymentId, 'paid');
    await sendProviderWebhook(ctx, providerPaymentId, 'paid').expect(200);
    await ctx.outboxDispatcher.runOnce();

    expect(await reservationStatus(ctx.db, reservationId)).toBe('confirmed');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('taken');
    expect(ctx.gateway.refunds).toHaveLength(0);

    // A later expiry run leaves the confirmed reservation alone.
    await ctx.expiryWorker.runOnce();
    expect(await reservationStatus(ctx.db, reservationId)).toBe('confirmed');
  });

  it('T10b: expiry worker applies a final status the provider reports, then releases the seat', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);
    const { reservationId, paymentId, providerPaymentId } = await reserveAndStartPayment(
      ctx,
      userId,
      seatIds[0],
    );

    ctx.gateway.setStatus(providerPaymentId, 'expired');
    await expireHoldNow(ctx.db, reservationId);
    const summary = await ctx.expiryWorker.runOnce();

    expect(summary.checkedWithProvider).toBe(1);
    expect(summary.stillPendingAtProvider).toBe(0);
    expect((await paymentRow(ctx.db, paymentId)).status).toBe('expired');

    await ctx.outboxDispatcher.runOnce();
    expect(await reservationStatus(ctx.db, reservationId)).toBe('failed');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('available');
  });

  it('T12: late success after release, seat still available -> honoured and confirmed', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);
    const { reservationId, paymentId, providerPaymentId } = await reserveAndStartPayment(
      ctx,
      userId,
      seatIds[0],
    );

    // The provider first reports the session as expired; the seat is released.
    await sendProviderWebhook(ctx, providerPaymentId, 'expired').expect(200);
    await ctx.outboxDispatcher.runOnce();
    expect(await reservationStatus(ctx.db, reservationId)).toBe('failed');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('available');

    // Then the provider reports that the money was taken after all.
    const late = await sendProviderWebhook(ctx, providerPaymentId, 'paid').expect(200);
    expect(late.body.outcome).toBe('applied');
    await ctx.outboxDispatcher.runOnce();

    expect(await reservationStatus(ctx.db, reservationId)).toBe('confirmed');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('taken');
    expect((await paymentRow(ctx.db, paymentId)).status).toBe('paid');
    expect(ctx.gateway.refunds).toHaveLength(0);
    expect(
      await countRows(
        ctx.db,
        `SELECT 1 FROM audit_log WHERE entity_id = $1 AND action = 'reservation.confirmed'
           AND details->>'recovery' = 'late_payment'`,
        [reservationId],
      ),
    ).toBe(1);
  });

  it('T13: late success after release, seat taken by someone else -> refunded, audit written, other reservation untouched', async () => {
    const errorLog = jest.spyOn(Logger.prototype, 'error');
    const { seatIds } = await createJameya(ctx.db);
    const firstUser = await createUser(ctx.db);
    const secondUser = await createUser(ctx.db);
    const first = await reserveAndStartPayment(ctx, firstUser, seatIds[0]);

    // The first user's payment expires and the seat is released.
    await sendProviderWebhook(ctx, first.providerPaymentId, 'expired').expect(200);
    await ctx.outboxDispatcher.runOnce();
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('available');

    // A second user holds the seat.
    const second = await reserve(ctx, secondUser, seatIds[0]).expect(201);

    // The first user's payment then succeeds at the provider.
    await sendProviderWebhook(ctx, first.providerPaymentId, 'paid').expect(200);
    await ctx.outboxDispatcher.runOnce();

    expect((await paymentRow(ctx.db, first.paymentId)).status).toBe('refunded');
    expect(ctx.gateway.refunds).toHaveLength(1);
    expect(ctx.gateway.refunds[0].providerPaymentId).toBe(first.providerPaymentId);
    expect(await reservationStatus(ctx.db, first.reservationId)).toBe('failed');

    // The second user's hold is untouched.
    expect(await reservationStatus(ctx.db, second.body.reservationId)).toBe('active');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('on_hold');

    const audit = await ctx.db.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE entity_id IN ($1, $2) ORDER BY created_at`,
      [first.paymentId, first.reservationId],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        'payment.refund_required',
        'payment.refunded',
        'reservation.late_payment_refunded',
      ]),
    );
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('"marker":"ALERT"'));
  });

  it('reconciliation retries a refund whose provider call failed', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const firstUser = await createUser(ctx.db);
    const secondUser = await createUser(ctx.db);
    const first = await reserveAndStartPayment(ctx, firstUser, seatIds[0]);
    await sendProviderWebhook(ctx, first.providerPaymentId, 'failed').expect(200);
    await ctx.outboxDispatcher.runOnce();
    await reserve(ctx, secondUser, seatIds[0]).expect(201);

    ctx.gateway.setFailRefund(true);
    await sendProviderWebhook(ctx, first.providerPaymentId, 'paid').expect(200);
    await ctx.outboxDispatcher.runOnce();
    expect((await paymentRow(ctx.db, first.paymentId)).status).toBe('refund_required');

    ctx.gateway.setFailRefund(false);
    const summary = await ctx.reconciliationJob.runOnce();
    expect(summary.refundsRetried).toBe(1);
    expect((await paymentRow(ctx.db, first.paymentId)).status).toBe('refunded');
    expect(ctx.gateway.refunds).toHaveLength(1);
  });

  it('reconciliation confirms a paid payment whose event was never consumed', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const userId = await createUser(ctx.db);
    const { reservationId, paymentId, providerPaymentId } = await reserveAndStartPayment(
      ctx,
      userId,
      seatIds[0],
    );
    await sendProviderWebhook(ctx, providerPaymentId, 'paid').expect(200);
    // Simulate a lost event: the outbox row is gone and the payment is old enough.
    await ctx.db.query('DELETE FROM outbox');
    await ctx.db.query(
      `UPDATE payments SET updated_at = now() - interval '5 minutes' WHERE id = $1`,
      [paymentId],
    );

    const summary = await ctx.reconciliationJob.runOnce();
    expect(summary.paidNotConfirmed).toBe(1);
    expect(await reservationStatus(ctx.db, reservationId)).toBe('confirmed');
    expect(await seatStatus(ctx.db, seatIds[0])).toBe('taken');
  });
});
