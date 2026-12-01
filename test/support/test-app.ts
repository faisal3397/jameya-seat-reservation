import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { APP_CONFIG, AppConfig, loadConfig } from '../../src/config/app-config';
import { DatabaseService } from '../../src/database/database.service';
import { runMigrations } from '../../src/database/migration-runner';
import { MockKycClient } from '../../src/kyc/mock-kyc-client';
import { OutboxDispatcher } from '../../src/outbox/outbox-dispatcher';
import { MockPaymentGateway } from '../../src/payments/gateway/mock-payment-gateway';
import { PaymentPollingWorker } from '../../src/payments/payment-polling.worker';
import { ReconciliationJob } from '../../src/reservations/reconciliation.job';
import { ReservationExpiryWorker } from '../../src/reservations/reservation-expiry.worker';
import { SeatsLeftCache } from '../../src/seats/seats-left.cache';

export interface TestContext {
  app: INestApplication;
  /** Base URL of the running HTTP server, for supertest. */
  server: string;
  config: AppConfig;
  db: Pool;
  kyc: MockKycClient;
  gateway: MockPaymentGateway;
  seatsLeft: SeatsLeftCache;
  expiryWorker: ReservationExpiryWorker;
  pollingWorker: PaymentPollingWorker;
  outboxDispatcher: OutboxDispatcher;
  reconciliationJob: ReconciliationJob;
  /** Truncates all tables and resets the mocks and caches. Call in beforeEach. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

const TABLES = [
  'audit_log',
  'processed_events',
  'outbox',
  'payment_webhook_events',
  'payments',
  'reservations',
  'seats',
  'jameyas',
  'users',
];

/**
 * Boots the real application (real controllers, services, SQL and
 * PostgreSQL) listening on a random local port. Only the external services
 * are mocks: the KYC client and the payment gateway. Background timers are
 * off; tests call each worker's runOnce() themselves.
 */
export async function createTestApp(overrides: Partial<AppConfig> = {}): Promise<TestContext> {
  const config: AppConfig = { ...loadConfig(), workersEnabled: false, ...overrides };

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .compile();

  const app = moduleRef.createNestApplication({ rawBody: true, logger: ['error', 'warn'] });
  configureApp(app);

  const pool = app.get(DatabaseService).getPool();
  await runMigrations(pool);

  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };

  const context: TestContext = {
    app,
    server: `http://127.0.0.1:${address.port}`,
    config,
    db: pool,
    kyc: app.get(MockKycClient),
    gateway: app.get(MockPaymentGateway),
    seatsLeft: app.get(SeatsLeftCache),
    expiryWorker: app.get(ReservationExpiryWorker),
    pollingWorker: app.get(PaymentPollingWorker),
    outboxDispatcher: app.get(OutboxDispatcher),
    reconciliationJob: app.get(ReconciliationJob),
    reset: async () => {
      await pool.query(`TRUNCATE ${TABLES.join(', ')} CASCADE`);
      context.kyc.reset();
      context.gateway.reset();
      context.seatsLeft.clear();
    },
    close: async () => {
      await app.close();
    },
  };
  return context;
}
