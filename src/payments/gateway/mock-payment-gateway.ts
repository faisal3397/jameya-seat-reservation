import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { APP_CONFIG, AppConfig } from '../../config/app-config';
import { signWebhookBody } from '../webhook-signature';
import {
  CreatePaymentRequest,
  CreatePaymentResult,
  PaymentGateway,
  ProviderPaymentStatus,
  RefundRequest,
} from './payment-gateway';

interface MockSession {
  providerPaymentId: string;
  idempotencyKey: string;
  amount: string;
  status: Exclude<ProviderPaymentStatus, 'not_found'>;
}

export interface MockWebhook {
  eventId: string;
  body: string;
  signature: string;
}

/**
 * In-memory payment provider. Tests drive it: set the provider-side status of
 * a payment, build signed webhooks (including duplicates and late ones), make
 * calls fail, and inspect refunds.
 */
@Injectable()
export class MockPaymentGateway implements PaymentGateway {
  private readonly sessionsByKey = new Map<string, MockSession>();
  private readonly sessionsByProviderId = new Map<string, MockSession>();
  public readonly refunds: RefundRequest[] = [];
  public createCallCount = 0;
  private failCreate = false;
  private failRefund = false;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async createPayment(request: CreatePaymentRequest): Promise<CreatePaymentResult> {
    this.createCallCount++;
    if (this.failCreate) {
      throw new Error('Mock provider: create failed');
    }
    let session = this.sessionsByKey.get(request.idempotencyKey);
    if (!session) {
      session = {
        providerPaymentId: `pay_${randomUUID()}`,
        idempotencyKey: request.idempotencyKey,
        amount: request.amount,
        status: 'pending',
      };
      this.sessionsByKey.set(session.idempotencyKey, session);
      this.sessionsByProviderId.set(session.providerPaymentId, session);
    }
    return {
      providerPaymentId: session.providerPaymentId,
      checkoutUrl: `https://checkout.provider.test/${session.providerPaymentId}`,
    };
  }

  async getPaymentStatus(idempotencyKey: string): Promise<ProviderPaymentStatus> {
    return this.sessionsByKey.get(idempotencyKey)?.status ?? 'not_found';
  }

  async refund(request: RefundRequest): Promise<void> {
    if (this.failRefund) {
      throw new Error('Mock provider: refund failed');
    }
    if (!this.refunds.some((refund) => refund.idempotencyKey === request.idempotencyKey)) {
      this.refunds.push(request);
    }
  }

  /** Changes what the provider reports for a payment, without sending a webhook. */
  setStatus(providerPaymentId: string, status: MockSession['status']): void {
    const session = this.sessionsByProviderId.get(providerPaymentId);
    if (!session) {
      throw new Error(`Mock provider: unknown payment ${providerPaymentId}`);
    }
    session.status = status;
  }

  /**
   * Builds a signed webhook body. Pass the same eventId again to simulate the
   * provider re-sending the same callback.
   */
  buildWebhook(
    providerPaymentId: string,
    status: 'paid' | 'failed' | 'expired',
    eventId: string = `evt_${randomUUID()}`,
  ): MockWebhook {
    const body = JSON.stringify({ eventId, providerPaymentId, status });
    return { eventId, body, signature: signWebhookBody(body, this.config.webhookSecret) };
  }

  setFailCreate(fail: boolean): void {
    this.failCreate = fail;
  }

  setFailRefund(fail: boolean): void {
    this.failRefund = fail;
  }

  reset(): void {
    this.sessionsByKey.clear();
    this.sessionsByProviderId.clear();
    this.refunds.length = 0;
    this.createCallCount = 0;
    this.failCreate = false;
    this.failRefund = false;
  }
}
