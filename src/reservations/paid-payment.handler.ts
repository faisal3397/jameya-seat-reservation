import { Injectable, Logger } from '@nestjs/common';
import { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';
import { PaymentsService } from '../payments/payments.service';
import { RefundService } from '../payments/refund.service';
import { AuditService } from '../audit/audit.service';
import { SeatsLeftCache } from '../seats/seats-left.cache';
import { SeatsRepository } from '../seats/seats.repository';
import { markEventProcessed } from './processed-events';
import { ReservationsRepository } from './reservations.repository';

export type PaidOutcome =
  'duplicate_event' | 'nothing_to_do' | 'confirmed' | 'recovered' | 'refund_required';

/**
 * What a successful payment means for the reservation and the seat.
 *
 * - Reservation active: confirm it and mark the seat taken. This is the normal path.
 * - Reservation expired or failed (a late success): try to re-acquire the seat.
 *   If the seat is still available and the user holds no other seat, confirm
 *   it (the documented expired|failed -> confirmed recovery path).
 * - Otherwise the seat cannot be given to this user. The payment is refunded
 *   and an ALERT is logged for operations. This is the only path in the system
 *   that starts a refund.
 *
 * Used by the outbox consumer (with an event id, for dedupe) and by the
 * reconciliation job (without one).
 */
@Injectable()
export class PaidPaymentHandler {
  private readonly logger = new Logger(PaidPaymentHandler.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly reservations: ReservationsRepository,
    private readonly seats: SeatsRepository,
    private readonly seatsLeft: SeatsLeftCache,
    private readonly payments: PaymentsService,
    private readonly refunds: RefundService,
    private readonly audit: AuditService,
  ) {}

  async handle(paymentId: string, actor: string, eventId?: string): Promise<PaidOutcome> {
    const result = await this.db.withTransaction(async (client) => {
      if (eventId && !(await markEventProcessed(client, eventId))) {
        return { outcome: 'duplicate_event' as const };
      }
      return this.applyInTransaction(client, paymentId, actor);
    });

    if (result.outcome === 'recovered' && result.jameyaId) {
      this.seatsLeft.onSeatHeld(result.jameyaId);
    }

    if (result.outcome === 'refund_required') {
      this.logger.error(
        JSON.stringify({
          marker: 'ALERT',
          alert: 'late_payment_refund',
          paymentId,
          reservationId: result.reservationId,
          reason: result.reason,
        }),
      );
      // Network call, after the transaction above has committed the intent.
      // If it fails, the payment stays refund_required and the reconciliation
      // job retries it.
      await this.refunds.completeRefund(paymentId, actor);
    }
    return result.outcome;
  }

  private async applyInTransaction(
    client: PoolClient,
    paymentId: string,
    actor: string,
  ): Promise<{ outcome: PaidOutcome; jameyaId?: string; reservationId?: string; reason?: string }> {
    const payment = await this.payments.lockById(client, paymentId);
    if (!payment || payment.status !== 'paid') {
      return { outcome: 'nothing_to_do' };
    }
    const reservation = await this.reservations.lockById(client, payment.reservation_id);
    if (!reservation || reservation.status === 'confirmed') {
      return { outcome: 'nothing_to_do' };
    }
    const details = { paymentId };

    if (reservation.status === 'active') {
      // The seat was held for this reservation the whole time (the expiry
      // worker never releases a seat while a payment is pending), so it is
      // still on_hold even if expires_at has passed.
      await this.reservations.transition(
        client,
        reservation.id,
        ['active'],
        'confirmed',
        actor,
        details,
      );
      const seat = await this.seats.take(client, reservation.seat_id, ['on_hold'], actor, {
        reservationId: reservation.id,
        ...details,
      });
      if (!seat.changed) {
        throw new Error(
          `Seat ${reservation.seat_id} of active reservation ${reservation.id} is not on_hold`,
        );
      }
      return { outcome: 'confirmed' };
    }

    let reason = `reservation is ${reservation.status}`;
    if (reservation.status === 'expired' || reservation.status === 'failed') {
      const seat = await this.seats.lock(client, reservation.seat_id);
      const hasOtherHold = await this.reservations.userHasActiveHold(client, reservation.user_id);
      if (seat?.status === 'available' && !hasOtherHold) {
        await this.reservations.transition(
          client,
          reservation.id,
          ['expired', 'failed'],
          'confirmed',
          actor,
          { ...details, recovery: 'late_payment' },
        );
        const taken = await this.seats.take(client, reservation.seat_id, ['available'], actor, {
          reservationId: reservation.id,
          recovery: 'late_payment',
          ...details,
        });
        return { outcome: 'recovered', jameyaId: taken.jameyaId };
      }
      reason = hasOtherHold ? 'user holds another seat' : `seat is ${seat?.status ?? 'missing'}`;
    }

    await this.refunds.markRefundRequired(client, paymentId, actor, reason);
    await this.audit.record(client, {
      entityType: 'reservation',
      entityId: reservation.id,
      action: 'reservation.late_payment_refunded',
      actor,
      details: { ...details, reason },
    });
    return { outcome: 'refund_required', reservationId: reservation.id, reason };
  }
}
