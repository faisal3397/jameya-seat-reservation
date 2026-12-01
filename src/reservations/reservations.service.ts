import { Inject, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { DomainError } from '../common/errors/domain-error';
import { ErrorCode } from '../common/errors/error-codes';
import { DatabaseService } from '../database/database.service';
import { isLockNotAvailable, isUniqueViolation } from '../database/postgres-errors';
import { EligibilityService } from '../kyc/eligibility.service';
import { PaymentsService } from '../payments/payments.service';
import { SeatsLeftCache } from '../seats/seats-left.cache';
import { SeatsRepository } from '../seats/seats.repository';
import { ReservationResponse, ReservationRow, toReservationResponse } from './reservation.row';
import { ReservationsRepository } from './reservations.repository';

export interface ReserveResult {
  /** False when an earlier request with the same idempotency key is being replayed. */
  created: boolean;
  reservation: ReservationResponse;
}

export interface ReservationDetails extends ReservationResponse {
  payment: { paymentId: string; status: string; expiresAt: string } | null;
}

@Injectable()
export class ReservationsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly reservations: ReservationsRepository,
    private readonly seats: SeatsRepository,
    private readonly seatsLeft: SeatsLeftCache,
    private readonly eligibility: EligibilityService,
    private readonly payments: PaymentsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Places a temporary hold on a seat.
   *
   * Everything slow or remote happens before the transaction (eligibility may
   * call KYC). The transaction itself only locks one seat row, inserts one
   * reservation, updates the seat and writes audit rows, so locks are held for
   * a few milliseconds.
   */
  async reserve(userId: string, seatId: string, idempotencyKey: string): Promise<ReserveResult> {
    // A retry of a request that already succeeded gets the original result,
    // even if the Jameya has since sold out.
    const previous = await this.reservations.findByUserAndKey(
      this.db.getPool(),
      userId,
      idempotencyKey,
    );
    if (previous) {
      return this.replay(previous, seatId);
    }

    const seat = await this.seats.findById(seatId);
    if (!seat) {
      throw new DomainError(ErrorCode.SEAT_NOT_FOUND, 'Seat not found');
    }

    // Fast pre-check from memory. Only a hint; the transaction below decides.
    if (!(await this.seatsLeft.hasSeatsLeft(seat.jameya_id))) {
      throw new DomainError(ErrorCode.SEAT_TAKEN, 'No seats left in this Jameya');
    }

    // May call KYC over the network, so it must run before any lock is taken.
    await this.eligibility.assertEligibleForReservation(userId, seat.max_risk_tier);

    try {
      const result = await this.db.withTransaction((client) =>
        this.holdSeatInTransaction(client, userId, seatId, idempotencyKey),
      );
      if (result.created) {
        this.seatsLeft.onSeatHeld(seat.jameya_id);
      }
      return result.created ? result : this.replay(result.row, seatId);
    } catch (error) {
      return this.mapReserveError(error, userId, seatId, idempotencyKey);
    }
  }

  private async holdSeatInTransaction(
    client: PoolClient,
    userId: string,
    seatId: string,
    idempotencyKey: string,
  ): Promise<
    { created: true; reservation: ReservationResponse } | { created: false; row: ReservationRow }
  > {
    // Serialises requests from the same user with the same key (a double tap).
    // Without it, the second request would fail the NOWAIT seat lock below and
    // answer SEAT_TAKEN while the first one is still committing. The lock key
    // is per user and key, so different users never wait on each other here.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `reserve:${userId}:${idempotencyKey}`,
    ]);
    const previous = await this.reservations.findByUserAndKey(client, userId, idempotencyKey);
    if (previous) {
      return { created: false, row: previous };
    }

    // FOR UPDATE NOWAIT: if another transaction is holding this seat right now,
    // fail at once (SQLSTATE 55P03, mapped to SEAT_TAKEN) instead of queueing.
    // Under a burst on one seat this keeps losers from tying up connections.
    const seat = await this.seats.lockNoWait(client, seatId);
    if (!seat || seat.status !== 'available') {
      throw new DomainError(ErrorCode.SEAT_TAKEN, 'This seat is no longer available');
    }

    const reservation = await this.reservations.insertActive(client, {
      seatId,
      userId,
      idempotencyKey,
      holdDurationSeconds: this.config.holdDurationSeconds,
    });
    await this.seats.hold(client, seatId, userId, reservation.id);
    return { created: true, reservation: toReservationResponse(reservation) };
  }

  private async mapReserveError(
    error: unknown,
    userId: string,
    seatId: string,
    idempotencyKey: string,
  ): Promise<ReserveResult> {
    if (isLockNotAvailable(error)) {
      throw new DomainError(ErrorCode.SEAT_TAKEN, 'This seat is no longer available');
    }
    if (isUniqueViolation(error, 'reservations_one_active_per_user')) {
      throw new DomainError(
        ErrorCode.USER_HAS_ACTIVE_HOLD,
        'You already hold a seat. Pay for it or release it first',
      );
    }
    if (isUniqueViolation(error, 'reservations_one_live_per_seat')) {
      // Backstop: should not happen while the seat row lock is taken, but if it
      // does, the database still refuses the double booking.
      throw new DomainError(ErrorCode.SEAT_TAKEN, 'This seat is no longer available');
    }
    if (isUniqueViolation(error, 'reservations_user_idempotency_key_unique')) {
      const existing = await this.reservations.findByUserAndKey(
        this.db.getPool(),
        userId,
        idempotencyKey,
      );
      if (existing) {
        return this.replay(existing, seatId);
      }
    }
    throw error;
  }

  private replay(row: ReservationRow, requestedSeatId: string): ReserveResult {
    if (row.seat_id !== requestedSeatId) {
      throw new DomainError(
        ErrorCode.IDEMPOTENCY_KEY_REUSED,
        'This Idempotency-Key was already used for a different seat',
      );
    }
    return { created: false, reservation: toReservationResponse(row) };
  }

  async getForOwner(userId: string, reservationId: string): Promise<ReservationDetails> {
    const row = await this.reservations.findById(this.db.getPool(), reservationId);
    if (!row || row.user_id !== userId) {
      // Same answer for "does not exist" and "not yours", so ids cannot be probed.
      throw new DomainError(ErrorCode.RESERVATION_NOT_FOUND, 'Reservation not found');
    }
    const payment = await this.payments.findLatestForReservation(this.db.getPool(), row.id);
    return {
      ...toReservationResponse(row),
      payment: payment
        ? {
            paymentId: payment.id,
            status: payment.status,
            expiresAt: payment.expires_at.toISOString(),
          }
        : null,
    };
  }

  /**
   * Releases an unpaid hold. Refused while a payment is pending (the user may
   * be on the checkout page and could still be charged) or already paid (the
   * confirmation is on its way). Releasing in either case could charge a user
   * for a seat they no longer hold.
   */
  async cancel(userId: string, reservationId: string): Promise<ReservationResponse> {
    const result = await this.db.withTransaction(async (client) => {
      const row = await this.reservations.lockById(client, reservationId);
      if (!row || row.user_id !== userId) {
        throw new DomainError(ErrorCode.RESERVATION_NOT_FOUND, 'Reservation not found');
      }
      const payment = await this.payments.findLatestForReservation(client, row.id);
      if (payment && (payment.status === 'pending' || payment.status === 'paid')) {
        throw new DomainError(
          ErrorCode.PAYMENT_IN_PROGRESS,
          'A payment for this reservation is in progress',
        );
      }
      const cancelled = await this.reservations.transition(
        client,
        row.id,
        ['active'],
        'cancelled',
        userId,
      );
      if (!cancelled) {
        throw new DomainError(ErrorCode.NOT_ACTIVE, 'This reservation is not active');
      }
      const seat = await this.seats.release(client, row.seat_id, userId, {
        reservationId: row.id,
        reason: 'cancelled',
      });
      return { row: { ...row, status: 'cancelled' as const }, jameyaId: seat.jameyaId };
    });

    if (result.jameyaId) {
      this.seatsLeft.onSeatReleased(result.jameyaId);
    }
    return toReservationResponse(result.row);
  }
}
