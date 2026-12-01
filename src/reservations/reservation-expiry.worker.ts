import { Injectable, Logger } from '@nestjs/common';
import { Actors } from '../common/actors';
import { DatabaseService } from '../database/database.service';
import { PaymentStatusService } from '../payments/payment-status.service';
import { PaymentsService } from '../payments/payments.service';
import { SeatsLeftCache } from '../seats/seats-left.cache';
import { SeatsRepository } from '../seats/seats.repository';
import { ReservationsRepository } from './reservations.repository';

const BATCH_SIZE = 100;

export interface ExpirySummary {
  /** Holds that ended and whose seats went back to available. */
  expired: number;
  /** Holds with a payment in flight, sent to the provider for a status check. */
  checkedWithProvider: number;
  /** Of those, how many the provider still reported as pending (seat kept). */
  stillPendingAtProvider: number;
}

/**
 * Ends holds whose expires_at has passed.
 *
 * Rule: a seat is released only when we know no money can arrive for it.
 * - No payment, or the latest payment failed/expired: release the seat now.
 * - Latest payment pending: ask the provider (after our transaction, never
 *   inside it) and apply its answer. If the provider still says pending, KEEP
 *   THE SEAT HELD. Releasing on our own timeout could let someone else take the
 *   seat while the first user's payment then succeeds, which is exactly the
 *   charge-then-refund case the business rule forbids. The payment expiry rule
 *   makes this rare: a session always ends PAYMENT_SAFETY_MARGIN before its hold.
 * - Latest payment paid: leave it; the payment.paid event confirms it.
 *
 * Several instances can run this at once: FOR UPDATE SKIP LOCKED gives each one
 * a disjoint set of rows instead of making them wait on each other.
 */
@Injectable()
export class ReservationExpiryWorker {
  private readonly logger = new Logger(ReservationExpiryWorker.name);
  private running = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly reservations: ReservationsRepository,
    private readonly seats: SeatsRepository,
    private readonly seatsLeft: SeatsLeftCache,
    private readonly payments: PaymentsService,
    private readonly paymentStatus: PaymentStatusService,
  ) {}

  async runOnce(): Promise<ExpirySummary> {
    const summary: ExpirySummary = {
      expired: 0,
      checkedWithProvider: 0,
      stillPendingAtProvider: 0,
    };
    if (this.running) {
      return summary;
    }
    this.running = true;
    try {
      const { releasedJameyaIds, pendingPaymentIds } = await this.expireBatch();
      summary.expired = releasedJameyaIds.length;
      releasedJameyaIds.forEach((jameyaId) => this.seatsLeft.onSeatReleased(jameyaId));

      // Provider calls happen here, after the batch transaction has committed.
      for (const paymentId of pendingPaymentIds) {
        summary.checkedWithProvider++;
        try {
          const providerStatus = await this.paymentStatus.syncWithProvider(
            paymentId,
            Actors.expiryWorker,
          );
          if (providerStatus === 'pending' || providerStatus === 'not_found') {
            summary.stillPendingAtProvider++;
            this.logger.warn(
              `Hold expired but payment ${paymentId} is still ${providerStatus} at the provider; keeping the seat held`,
            );
          }
        } catch (error) {
          this.logger.error(
            `Provider check for payment ${paymentId} failed: ${(error as Error).message}`,
          );
        }
      }
      return summary;
    } finally {
      this.running = false;
    }
  }

  private async expireBatch(): Promise<{
    releasedJameyaIds: string[];
    pendingPaymentIds: string[];
  }> {
    return this.db.withTransaction(async (client) => {
      const due = await client.query<{ id: string; seat_id: string }>(
        `SELECT id, seat_id FROM reservations
         WHERE status = 'active' AND expires_at < now()
         ORDER BY expires_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [BATCH_SIZE],
      );

      const releasedJameyaIds: string[] = [];
      const pendingPaymentIds: string[] = [];
      for (const reservation of due.rows) {
        const payment = await this.payments.findLatestForReservation(client, reservation.id);
        if (payment?.status === 'pending') {
          pendingPaymentIds.push(payment.id);
          continue;
        }
        if (payment && payment.status !== 'failed' && payment.status !== 'expired') {
          continue;
        }
        const details = { reason: 'hold_expired', lastPaymentStatus: payment?.status ?? null };
        await this.reservations.transition(
          client,
          reservation.id,
          ['active'],
          'expired',
          Actors.expiryWorker,
          details,
        );
        const seat = await this.seats.release(client, reservation.seat_id, Actors.expiryWorker, {
          reservationId: reservation.id,
          ...details,
        });
        if (seat.jameyaId) {
          releasedJameyaIds.push(seat.jameyaId);
        }
      }
      return { releasedJameyaIds, pendingPaymentIds };
    });
  }
}
