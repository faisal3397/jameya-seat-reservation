import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { OutboxModule } from '../outbox/outbox.module';
import { MockPaymentGateway } from './gateway/mock-payment-gateway';
import { PAYMENT_GATEWAY } from './gateway/payment-gateway';
import { PaymentPollingWorker } from './payment-polling.worker';
import { PaymentStatusService } from './payment-status.service';
import { PaymentsService } from './payments.service';
import { RefundService } from './refund.service';
import { WebhookSignatureGuard } from './webhook-signature.guard';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  imports: [AuditModule, OutboxModule],
  controllers: [WebhooksController],
  providers: [
    MockPaymentGateway,
    // Swap this binding for a real provider client in production.
    { provide: PAYMENT_GATEWAY, useExisting: MockPaymentGateway },
    PaymentsService,
    PaymentStatusService,
    RefundService,
    WebhooksService,
    WebhookSignatureGuard,
    PaymentPollingWorker,
  ],
  exports: [
    PaymentsService,
    PaymentStatusService,
    RefundService,
    PaymentPollingWorker,
    MockPaymentGateway,
  ],
})
export class PaymentsModule {}
