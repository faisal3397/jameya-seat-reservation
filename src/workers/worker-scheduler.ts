import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { OutboxDispatcher } from '../outbox/outbox-dispatcher';
import { PaymentPollingWorker } from '../payments/payment-polling.worker';
import { ReconciliationJob } from '../reservations/reconciliation.job';
import { ReservationExpiryWorker } from '../reservations/reservation-expiry.worker';

interface Runnable {
  runOnce(): Promise<unknown>;
}

/**
 * Runs the background workers on fixed intervals. Each worker exposes runOnce()
 * and guards itself against overlapping runs, so tests can call runOnce()
 * directly with WORKERS_ENABLED=false and no timers involved.
 */
@Injectable()
export class WorkerScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(WorkerScheduler.name);
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly expiryWorker: ReservationExpiryWorker,
    private readonly pollingWorker: PaymentPollingWorker,
    private readonly outboxDispatcher: OutboxDispatcher,
    private readonly reconciliationJob: ReconciliationJob,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.workersEnabled) {
      this.logger.log('Background workers are disabled (WORKERS_ENABLED=false)');
      return;
    }
    this.schedule('reservation-expiry', this.expiryWorker, this.config.expiryWorkerIntervalMs);
    this.schedule('payment-polling', this.pollingWorker, this.config.paymentPollIntervalMs);
    this.schedule('outbox-dispatch', this.outboxDispatcher, this.config.outboxDispatchIntervalMs);
    this.schedule('reconciliation', this.reconciliationJob, this.config.reconciliationIntervalMs);
  }

  onApplicationShutdown(): void {
    this.timers.forEach((timer) => clearInterval(timer));
    this.timers.length = 0;
  }

  private schedule(name: string, worker: Runnable, intervalMs: number): void {
    const timer = setInterval(() => {
      worker.runOnce().catch((error: unknown) => {
        this.logger.error(`Worker ${name} failed: ${(error as Error).message}`);
      });
    }, intervalMs);
    this.timers.push(timer);
    this.logger.log(`Worker ${name} scheduled every ${intervalMs}ms`);
  }
}
