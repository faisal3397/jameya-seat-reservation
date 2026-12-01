import { Agent } from 'http';
import { createJameya, createUsers, countRows, reserve, seatStatus } from './support/fixtures';
import { createTestApp, TestContext } from './support/test-app';

/**
 * Concurrency tests. All requests go through the real HTTP stack into a real
 * PostgreSQL, with the default connection pool size (DATABASE_POOL_MAX = 20).
 */
describe('Reservation concurrency', () => {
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

  it('T01: 100 users reserving the same seat at once -> exactly one hold, 99 SEAT_TAKEN', async () => {
    const { seatIds } = await createJameya(ctx.db);
    const seatId = seatIds[11];
    const userIds = await createUsers(ctx.db, 100);

    const responses = await Promise.all(userIds.map((userId) => reserve(ctx, userId, seatId)));

    const created = responses.filter((response) => response.status === 201);
    const rejected = responses.filter((response) => response.status === 409);
    expect(created).toHaveLength(1);
    expect(rejected).toHaveLength(99);
    rejected.forEach((response) => expect(response.body.error.code).toBe('SEAT_TAKEN'));

    expect(await seatStatus(ctx.db, seatId)).toBe('on_hold');
    expect(
      await countRows(
        ctx.db,
        `SELECT 1 FROM reservations WHERE seat_id = $1 AND status = 'active'`,
        [seatId],
      ),
    ).toBe(1);
  });

  it('T02: 1000 users reserving random seats of one 12-seat Jameya at once -> at most 12 holds, no double booking', async () => {
    const { seatIds } = await createJameya(ctx.db, 12);
    const userIds = await createUsers(ctx.db, 1000);

    // Deterministic pseudo-random seat choice (mulberry32), so a failure can be reproduced.
    let state = 20240601;
    const nextSeat = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      const random = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      return seatIds[Math.floor(random * seatIds.length)];
    };
    const choices = userIds.map((userId) => ({ userId, seatId: nextSeat() }));
    const requestedSeats = new Set(choices.map((choice) => choice.seatId));
    expect(requestedSeats.size).toBe(12);

    // All 1000 requests are issued in the same tick. They share 100 keep-alive
    // connections, so 100 are in flight at any moment and the rest queue in the
    // client. Opening 1000 new TCP connections in one instant overflows the
    // operating system's listen backlog (128 on macOS) and the kernel resets
    // some of them before the service ever sees the request. That is a limit of
    // a single test process on one machine, not of the service, which in
    // production sits behind a load balancer that keeps connections open.
    const agent = new Agent({ keepAlive: true, maxSockets: 100 });
    const startedAt = Date.now();
    let responses;
    try {
      responses = await Promise.all(
        choices.map(({ userId, seatId }) => reserve(ctx, userId, seatId, undefined, agent)),
      );
    } finally {
      agent.destroy();
    }
    const elapsedMs = Date.now() - startedAt;

    const created = responses.filter((response) => response.status === 201);
    const unexpected = responses.filter(
      (response) =>
        response.status !== 201 &&
        !(response.status === 409 && response.body.error?.code === 'SEAT_TAKEN'),
    );
    console.log(
      `T02: 1000 concurrent reserve requests over HTTP, pool size ${ctx.config.databasePoolMax}: ` +
        `${created.length} holds, ${responses.length - created.length} SEAT_TAKEN, ${elapsedMs} ms`,
    );

    expect(unexpected).toEqual([]);
    expect(created.length).toBeLessThanOrEqual(12);
    // Every seat was requested, and a lock holder never fails after taking the
    // lock, so every seat ends up held by exactly one of the users.
    expect(created.length).toBe(12);

    // Database invariants.
    expect(await countRows(ctx.db, `SELECT 1 FROM reservations WHERE status = 'active'`)).toBe(
      created.length,
    );
    expect(
      await countRows(
        ctx.db,
        `SELECT seat_id FROM reservations WHERE status IN ('active', 'confirmed')
         GROUP BY seat_id HAVING count(*) > 1`,
      ),
    ).toBe(0);
    expect(
      await countRows(
        ctx.db,
        `SELECT user_id FROM reservations WHERE status = 'active' GROUP BY user_id HAVING count(*) > 1`,
      ),
    ).toBe(0);
    expect(await countRows(ctx.db, `SELECT 1 FROM seats WHERE status = 'on_hold'`)).toBe(
      created.length,
    );
    // Every 201 corresponds to an active reservation on an on_hold seat.
    for (const response of created) {
      const rows = await ctx.db.query(
        `SELECT r.status AS reservation_status, s.status AS seat_status
         FROM reservations r JOIN seats s ON s.id = r.seat_id WHERE r.id = $1`,
        [response.body.reservationId],
      );
      expect(rows.rows[0]).toEqual({ reservation_status: 'active', seat_status: 'on_hold' });
    }
  });
});
