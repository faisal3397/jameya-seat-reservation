import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors/domain-error';
import { ErrorCode } from '../common/errors/error-codes';
import { DatabaseService, Queryable } from '../database/database.service';
import { PAYMENT_GATEWAY, PaymentGateway } from './gateway/payment-gateway';
import { PAYMENT_COLUMNS, PaymentRow } from './payment.row';

export interface NewPayment {
  reservationId: string;
  amount: string;
  expiresAt: Date;
  actor: string;
}

/**
 * Payment records and the provider session.
 *
 * Module boundary: this module reads and writes only payments, outbox,
 * payment_webhook_events and audit rows. It never touches reservations or
 * seats. The reservation side decides what a payment result means for a seat.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
  ) {}

  async findById(db: Queryable, paymentId: string): Promise<PaymentRow | undefined> {
    const result = await db.query<PaymentRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id = $1`,
      [paymentId],
    );
    return result.rows[0];
  }

  async lockById(client: Queryable, paymentId: string): Promise<PaymentRow | undefined> {
    const result = await client.query<PaymentRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id = $1 FOR UPDATE`,
      [paymentId],
    );
    return result.rows[0];
  }

  async findLatestForReservation(
    db: Queryable,
    reservationId: string,
  ): Promise<PaymentRow | undefined> {
    const result = await db.query<PaymentRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE reservation_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [reservationId],
    );
    return result.rows[0];
  }

  /**
   * Inserts a pending payment with a fresh idempotency key that we will send to
   * the provider. Runs in the caller's transaction. The partial unique index
   * payments_one_pending_per_reservation rejects a second pending payment for
   * the same reservation; the caller handles that.
   */
  async createPending(client: Queryable, payment: NewPayment): Promise<PaymentRow> {
    const result = await client.query<PaymentRow>(
      `INSERT INTO payments (reservation_id, amount, currency, status, idempotency_key, expires_at)
       VALUES ($1, $2, 'SAR', 'pending', $3, $4)
       RETURNING ${PAYMENT_COLUMNS}`,
      [payment.reservationId, payment.amount, randomUUID(), payment.expiresAt],
    );
    const row = result.rows[0];
    await this.audit.record(client, {
      entityType: 'payment',
      entityId: row.id,
      action: 'payment.pending',
      actor: payment.actor,
      details: { reservationId: row.reservation_id, amount: row.amount, expiresAt: row.expires_at },
    });
    return row;
  }

  /**
   * Opens (or re-opens) the provider checkout session for a pending payment.
   *
   * This is a network call and is made after the transaction that created the
   * payment has committed. The create call is idempotent on our key, so calling
   * it again for an existing payment returns the same session; that is how a
   * repeated "start payment" gets its checkout URL back.
   */
  async openProviderSession(payment: PaymentRow): Promise<{ checkoutUrl: string }> {
    let session;
    try {
      session = await this.gateway.createPayment({
        idempotencyKey: payment.idempotency_key,
        amount: payment.amount,
        currency: payment.currency,
        expiresAt: payment.expires_at,
      });
    } catch (error) {
      // The payment stays pending without a provider id. A retry of the same
      // request reuses it, and the workers resolve it from the provider by our
      // key. No money can move without a checkout session.
      this.logger.warn(
        `Provider create failed for payment ${payment.id}: ${(error as Error).message}`,
      );
      throw new DomainError(
        ErrorCode.PAYMENT_PROVIDER_UNAVAILABLE,
        'Payment provider is temporarily unavailable, please retry',
      );
    }

    if (payment.provider_payment_id === null) {
      await this.db.query(
        `UPDATE payments SET provider_payment_id = $2, updated_at = now()
         WHERE id = $1 AND provider_payment_id IS NULL`,
        [payment.id, session.providerPaymentId],
      );
    }
    return { checkoutUrl: session.checkoutUrl };
  }
}
