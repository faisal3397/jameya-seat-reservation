import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { KycModule } from '../kyc/kyc.module';
import { OutboxModule } from '../outbox/outbox.module';
import { PaymentsModule } from '../payments/payments.module';
import { SeatsModule } from '../seats/seats.module';
import { PaidPaymentHandler } from './paid-payment.handler';
import { PaymentEventsConsumer } from './payment-events.consumer';
import { ReconciliationJob } from './reconciliation.job';
import { ReservationExpiryWorker } from './reservation-expiry.worker';
import { ReservationPaymentsService } from './reservation-payments.service';
import { ReservationsController } from './reservations.controller';
import { ReservationsRepository } from './reservations.repository';
import { ReservationsService } from './reservations.service';

@Module({
  imports: [AuditModule, KycModule, OutboxModule, PaymentsModule, SeatsModule],
  controllers: [ReservationsController],
  providers: [
    ReservationsRepository,
    ReservationsService,
    ReservationPaymentsService,
    PaidPaymentHandler,
    PaymentEventsConsumer,
    ReservationExpiryWorker,
    ReconciliationJob,
  ],
  exports: [ReservationExpiryWorker, ReconciliationJob],
})
export class ReservationsModule {}
