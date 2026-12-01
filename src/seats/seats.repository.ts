import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { DatabaseService, Queryable } from '../database/database.service';
import { RiskTier } from '../kyc/kyc-client';

export type SeatStatus = 'available' | 'on_hold' | 'taken';

export interface SeatRow {
  id: string;
  jameya_id: string;
  seat_number: number;
  payout_month: string;
  joining_fee: string;
  max_risk_tier: RiskTier;
  status: SeatStatus;
}

const SEAT_COLUMNS = `id, jameya_id, seat_number, to_char(payout_month, 'YYYY-MM-DD') AS payout_month,
  joining_fee, max_risk_tier, status`;

/**
 * Seat reads and seat state transitions.
 *
 * Every transition is a guarded UPDATE: the WHERE clause names the status the
 * seat must currently be in. If another actor already moved the seat, zero rows
 * change and the caller sees false. Each transition writes its audit row with
 * the same client, so both commit together.
 */
@Injectable()
export class SeatsRepository {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async findById(seatId: string): Promise<SeatRow | undefined> {
    const rows = await this.db.query<SeatRow>(`SELECT ${SEAT_COLUMNS} FROM seats WHERE id = $1`, [
      seatId,
    ]);
    return rows[0];
  }

  async listForJameya(jameyaId: string): Promise<SeatRow[]> {
    return this.db.query<SeatRow>(
      `SELECT ${SEAT_COLUMNS} FROM seats WHERE jameya_id = $1 ORDER BY seat_number`,
      [jameyaId],
    );
  }

  async countAvailable(jameyaId: string): Promise<number> {
    const rows = await this.db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM seats WHERE jameya_id = $1 AND status = 'available'`,
      [jameyaId],
    );
    return rows[0].count;
  }

  /**
   * Locks the seat row for the rest of the transaction. NOWAIT makes PostgreSQL
   * fail immediately with SQLSTATE 55P03 instead of queueing behind another
   * transaction that holds the lock. Under a burst for one seat, the losers get
   * an instant answer and do not pile up holding pool connections.
   */
  async lockNoWait(client: Queryable, seatId: string): Promise<SeatRow | undefined> {
    const result = await client.query<SeatRow>(
      `SELECT ${SEAT_COLUMNS} FROM seats WHERE id = $1 FOR UPDATE NOWAIT`,
      [seatId],
    );
    return result.rows[0];
  }

  /** Locks the seat row, waiting for other holders. Used only by background paths. */
  async lock(client: Queryable, seatId: string): Promise<SeatRow | undefined> {
    const result = await client.query<SeatRow>(
      `SELECT ${SEAT_COLUMNS} FROM seats WHERE id = $1 FOR UPDATE`,
      [seatId],
    );
    return result.rows[0];
  }

  /** available -> on_hold */
  async hold(client: Queryable, seatId: string, actor: string, reservationId: string) {
    return this.transition(client, seatId, ['available'], 'on_hold', actor, { reservationId });
  }

  /** on_hold -> available */
  async release(
    client: Queryable,
    seatId: string,
    actor: string,
    details: Record<string, unknown>,
  ) {
    return this.transition(client, seatId, ['on_hold'], 'available', actor, details);
  }

  /**
   * on_hold -> taken (normal confirmation), or available -> taken when a late
   * successful payment re-acquires a released seat.
   */
  async take(
    client: Queryable,
    seatId: string,
    from: SeatStatus[],
    actor: string,
    details: Record<string, unknown>,
  ) {
    return this.transition(client, seatId, from, 'taken', actor, details);
  }

  private async transition(
    client: Queryable,
    seatId: string,
    from: SeatStatus[],
    to: SeatStatus,
    actor: string,
    details: Record<string, unknown>,
  ): Promise<{ changed: boolean; jameyaId?: string }> {
    const result = await client.query<{ jameya_id: string }>(
      `UPDATE seats SET status = $2, updated_at = now()
       WHERE id = $1 AND status = ANY($3::text[])
       RETURNING jameya_id`,
      [seatId, to, from],
    );
    if (result.rowCount === 0) {
      return { changed: false };
    }
    await this.audit.record(client, {
      entityType: 'seat',
      entityId: seatId,
      action: `seat.${to}`,
      actor,
      details: { from, ...details },
    });
    return { changed: true, jameyaId: result.rows[0].jameya_id };
  }
}
