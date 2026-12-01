import { Inject, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { DomainError } from '../common/errors/domain-error';
import { ErrorCode } from '../common/errors/error-codes';
import { DatabaseService } from '../database/database.service';
import { isUniqueViolation } from '../database/postgres-errors';
import { EligibilityService } from '../kyc/eligibility.service';
import { computePaymentWindow } from '../payments/payment-expiry';
import { PaymentRow } from '../payments/payment.row';
import { PaymentsService } from '../payments/payments.service';
import { SeatsRepository } from '../seats/seats.repository';
import { ReservationRow } from './reservation.row';
import { ReservationsRepository } from './reservations.repository';

export interface StartPaymentResponse {
  paymentId: string;
  status: 'pending';
  expiresAt: string;
  checkoutUrl: string;
}

export interface StartPaymentResult {
  /** False when an existing pending payment is returned. */
  created: boolean;
  payment: StartPaymentResponse;
}

/**
 * Starts payment for an active hold. Order of work:
 *   1. cheap checks without locks (ownership, status)
 *   2. live KYC check (network, outside any transaction)
 *   3. short transaction: lock the reservation, re-check, apply the payment
 *      expiry rule, insert the pending payment
 *   4. after commit: open the provider session (network)
 *
 * Locking the reservation row in step 3 serialises this with cancel and with
 * the expiry worker, which lock the same row.
 */
@Injectable()
export class ReservationPaymentsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly reservations: ReservationsRepository,
    private readonly seats: SeatsRepository,
    private readonly payments: PaymentsService,
    private readonly eligibility: EligibilityService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async startPayment(userId: string, reservationId: string): Promise<StartPaymentResult> {
    const reservation = await this.reservations.findById(this.db.getPool(), reservationId);
    if (!reservation || reservation.user_id !== userId) {
      throw new DomainError(ErrorCode.RESERVATION_NOT_FOUND, 'Reservation not found');
    }

    const latest = await this.payments.findLatestForReservation(this.db.getPool(), reservationId);
    if (latest?.status === 'pending') {
      return this.respond(latest, false);
    }
    this.assertCanStartPayment(reservation, latest);
    // Refuse a hold that is about to run out before spending a KYC call on it.
    // The transaction below repeats this check under the row lock.
    const [{ db_now: dbNow }] = await this.db.query<{ db_now: Date }>('SELECT now() AS db_now');
    this.paymentWindowOrThrow(dbNow, reservation.expires_at);

    const seat = await this.seats.findById(reservation.seat_id);
    if (!seat) {
      throw new DomainError(ErrorCode.SEAT_NOT_FOUND, 'Seat not found');
    }

    // Live KYC: this is the last check before money moves. Outside the transaction.
    await this.eligibility.assertEligibleForPayment(userId, seat.max_risk_tier);

    let outcome: { payment: PaymentRow; created: boolean };
    try {
      outcome = await this.db.withTransaction((client) =>
        this.createPaymentInTransaction(client, reservationId, seat.joining_fee, userId),
      );
    } catch (error) {
      if (!isUniqueViolation(error, 'payments_one_pending_per_reservation')) {
        throw error;
      }
      // Backstop for a concurrent start: return the payment that won.
      const pending = await this.payments.findLatestForReservation(
        this.db.getPool(),
        reservationId,
      );
      if (!pending || pending.status !== 'pending') {
        throw error;
      }
      outcome = { payment: pending, created: false };
    }

    return this.respond(outcome.payment, outcome.created);
  }

  private async createPaymentInTransaction(
    client: PoolClient,
    reservationId: string,
    amount: string,
    userId: string,
  ): Promise<{ payment: PaymentRow; created: boolean }> {
    const locked = await client.query<ReservationRow & { db_now: Date }>(
      `SELECT id, user_id, status, expires_at, now() AS db_now
       FROM reservations WHERE id = $1 FOR UPDATE`,
      [reservationId],
    );
    const reservation = locked.rows[0];
    const latest = await this.payments.findLatestForReservation(client, reservationId);
    if (latest?.status === 'pending') {
      return { payment: latest, created: false };
    }
    this.assertCanStartPayment(reservation, latest);

    const paymentExpiresAt = this.paymentWindowOrThrow(reservation.db_now, reservation.expires_at);

    const payment = await this.payments.createPending(client, {
      reservationId,
      amount,
      expiresAt: paymentExpiresAt,
      actor: userId,
    });
    return { payment, created: true };
  }

  /**
   * The payment session must end before the hold does (see computePaymentWindow).
   * Returns the payment's expires_at, or throws HOLD_EXPIRING if the window
   * left would be shorter than MIN_PAYMENT_WINDOW_SECONDS.
   */
  private paymentWindowOrThrow(dbNow: Date, holdExpiresAt: Date): Date {
    const window = computePaymentWindow(dbNow, holdExpiresAt, this.config);
    if (!window.isLongEnough) {
      throw new DomainError(
        ErrorCode.HOLD_EXPIRING,
        'Not enough time left on this hold to complete a payment',
      );
    }
    return window.expiresAt;
  }

  private assertCanStartPayment(reservation: ReservationRow, latest: PaymentRow | undefined): void {
    if (reservation.status !== 'active') {
      throw new DomainError(ErrorCode.NOT_ACTIVE, 'This reservation is not active');
    }
    // A finished payment ends this hold: paid means confirmation is on its way;
    // failed or expired means the hold is about to be released.
    if (latest) {
      throw new DomainError(
        ErrorCode.NOT_ACTIVE,
        'A payment for this reservation already finished',
      );
    }
  }

  private async respond(payment: PaymentRow, created: boolean): Promise<StartPaymentResult> {
    const { checkoutUrl } = await this.payments.openProviderSession(payment);
    return {
      created,
      payment: {
        paymentId: payment.id,
        status: 'pending',
        expiresAt: payment.expires_at.toISOString(),
        checkoutUrl,
      },
    };
  }
}
