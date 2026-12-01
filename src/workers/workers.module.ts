import { Module } from '@nestjs/common';
import { OutboxModule } from '../outbox/outbox.module';
import { PaymentsModule } from '../payments/payments.module';
import { ReservationsModule } from '../reservations/reservations.module';
import { WorkerScheduler } from './worker-scheduler';

@Module({
  imports: [OutboxModule, PaymentsModule, ReservationsModule],
  providers: [WorkerScheduler],
})
export class WorkersModule {}
