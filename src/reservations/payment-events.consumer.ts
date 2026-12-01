import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Actors } from '../common/actors';
import { DatabaseService } from '../database/database.service';
import { OutboxDispatcher } from '../outbox/outbox-dispatcher';
import { OutboxEvent } from '../outbox/outbox-event';
import { PaymentEventType, PaymentResultPayload } from '../payments/payment-events';
import { SeatsLeftCache } from '../seats/seats-left.cache';
import { SeatsRepository } from '../seats/seats.repository';
import { PaidPaymentHandler } from './paid-payment.handler';
import { markEventProcessed } from './processed-events';
import { ReservationsRepository } from './reservations.repository';

/**
 * Reservation-side consumer of payment results. In production these events
 * arrive from RabbitMQ; here the in-process OutboxDispatcher delivers them.
 * Delivery is at-least-once, so every handler records the event id in
 * processed_events in the same transaction as its effects.
 */
@Injectable()
export class PaymentEventsConsumer implements OnModuleInit {
  private readonly logger = new Logger(PaymentEventsConsumer.name);

  constructor(
    private readonly dispatcher: OutboxDispatcher,
    private readonly db: DatabaseService,
    private readonly reservations: ReservationsRepository,
    private readonly seats: SeatsRepository,
    private readonly seatsLeft: SeatsLeftCache,
    private readonly paidHandler: PaidPaymentHandler,
  ) {}

  onModuleInit(): void {
    this.dispatcher.registerHandler(PaymentEventType.paid, (event) => this.onPaid(event));
    this.dispatcher.registerHandler(PaymentEventType.failed, (event) => this.onFailed(event));
    this.dispatcher.registerHandler(PaymentEventType.expired, (event) => this.onFailed(event));
  }

  async onPaid(event: OutboxEvent): Promise<void> {
    const payload = event.payload as PaymentResultPayload;
    const outcome = await this.paidHandler.handle(
      payload.paymentId,
      Actors.paymentEvents,
      event.id,
    );
    this.logger.log(`payment.paid ${payload.paymentId}: ${outcome}`);
  }

  /**
   * payment.failed and payment.expired: the payment reached a final non-paid
   * status, so an active hold ends as failed and its seat is released.
   */
  async onFailed(event: OutboxEvent): Promise<void> {
    const payload = event.payload as PaymentResultPayload;
    const jameyaId = await this.db.withTransaction(async (client) => {
      if (!(await markEventProcessed(client, event.id))) {
        return undefined;
      }
      const reservation = await this.reservations.lockById(client, payload.reservationId);
      if (!reservation || reservation.status !== 'active') {
        return undefined;
      }
      const details = { paymentId: payload.paymentId, paymentStatus: payload.status };
      await this.reservations.transition(
        client,
        reservation.id,
        ['active'],
        'failed',
        Actors.paymentEvents,
        details,
      );
      const seat = await this.seats.release(client, reservation.seat_id, Actors.paymentEvents, {
        reservationId: reservation.id,
        ...details,
      });
      return seat.jameyaId;
    });
    if (jameyaId) {
      this.seatsLeft.onSeatReleased(jameyaId);
    }
  }
}
