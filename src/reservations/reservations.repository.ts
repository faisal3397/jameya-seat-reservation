import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { Queryable } from '../database/database.service';
import { RESERVATION_COLUMNS, ReservationRow, ReservationStatus } from './reservation.row';

export interface NewReservation {
  seatId: string;
  userId: string;
  idempotencyKey: string;
  holdDurationSeconds: number;
}

/**
 * Reservation reads and reservation state transitions.
 *
 * Every transition is a guarded UPDATE (WHERE id = $1 AND status = ANY($from)).
 * A webhook-driven confirmation, the expiry worker and a user cancel can race
 * for the same row; only the first one changes it, the others see zero rows
 * affected and back off. Each transition writes its audit row with the same
 * client, so both commit together.
 */
@Injectable()
export class ReservationsRepository {
  constructor(private readonly audit: AuditService) {}

  async findById(db: Queryable, id: string): Promise<ReservationRow | undefined> {
    const result = await db.query<ReservationRow>(
      `SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE id = $1`,
      [id],
    );
    return result.rows[0];
  }

  async findByUserAndKey(
    db: Queryable,
    userId: string,
    idempotencyKey: string,
  ): Promise<ReservationRow | undefined> {
    const result = await db.query<ReservationRow>(
      `SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE user_id = $1 AND idempotency_key = $2`,
      [userId, idempotencyKey],
    );
    return result.rows[0];
  }

  async lockById(client: Queryable, id: string): Promise<ReservationRow | undefined> {
    const result = await client.query<ReservationRow>(
      `SELECT ${RESERVATION_COLUMNS} FROM reservations WHERE id = $1 FOR UPDATE`,
      [id],
    );
    return result.rows[0];
  }

  async userHasActiveHold(client: Queryable, userId: string): Promise<boolean> {
    const result = await client.query(
      `SELECT 1 FROM reservations WHERE user_id = $1 AND status = 'active'`,
      [userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Inserts an active hold. expires_at comes from the database clock, so every
   * instance and every worker agrees on when a hold ends. The partial unique
   * indexes may reject the insert (one live reservation per seat, one active
   * hold per user); the caller maps those errors.
   */
  async insertActive(client: Queryable, reservation: NewReservation): Promise<ReservationRow> {
    const result = await client.query<ReservationRow>(
      `INSERT INTO reservations (seat_id, user_id, status, expires_at, idempotency_key, created_by, updated_by)
       VALUES ($1, $2, 'active', now() + make_interval(secs => $3), $4, $5, $5)
       RETURNING ${RESERVATION_COLUMNS}`,
      [
        reservation.seatId,
        reservation.userId,
        reservation.holdDurationSeconds,
        reservation.idempotencyKey,
        reservation.userId, // created_by / updated_by: the user acted for themselves
      ],
    );
    const row = result.rows[0];
    await this.audit.record(client, {
      entityType: 'reservation',
      entityId: row.id,
      action: 'reservation.active',
      actor: reservation.userId,
      details: { seatId: row.seat_id, expiresAt: row.expires_at },
    });
    return row;
  }

  async transition(
    client: Queryable,
    id: string,
    from: ReservationStatus[],
    to: ReservationStatus,
    actor: string,
    details: Record<string, unknown> = {},
  ): Promise<boolean> {
    const result = await client.query(
      `UPDATE reservations SET status = $2, updated_by = $4, updated_at = now()
       WHERE id = $1 AND status = ANY($3::text[])`,
      [id, to, from, actor],
    );
    if (result.rowCount === 0) {
      return false;
    }
    await this.audit.record(client, {
      entityType: 'reservation',
      entityId: id,
      action: `reservation.${to}`,
      actor,
      details: { from, ...details },
    });
    return true;
  }
}
