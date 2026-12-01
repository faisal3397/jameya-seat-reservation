/**
 * Runtime configuration, read once from environment variables at startup.
 * Defaults match the specification so the service runs with no .env file.
 */
export interface AppConfig {
  port: number;
  databaseUrl: string;
  databasePoolMax: number;

  holdDurationSeconds: number;
  paymentTimeoutSeconds: number;
  paymentSafetyMarginSeconds: number;
  minPaymentWindowSeconds: number;

  kycReserveCacheMaxAgeSeconds: number;
  kycFallbackMaxAgeSeconds: number;
  kycTimeoutMs: number;

  workersEnabled: boolean;
  expiryWorkerIntervalMs: number;
  paymentPollIntervalMs: number;
  outboxDispatchIntervalMs: number;
  reconciliationIntervalMs: number;

  webhookSecret: string;
}

/** Injection token for the AppConfig object. */
export const APP_CONFIG = Symbol('APP_CONFIG');

function readInt(env: NodeJS.ProcessEnv, name: string, defaultValue: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative integer, got "${raw}"`);
  }
  return value;
}

function readBool(env: NodeJS.ProcessEnv, name: string, defaultValue: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  return raw === 'true' || raw === '1';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: readInt(env, 'PORT', 3000),
    databaseUrl: env.DATABASE_URL ?? '',
    databasePoolMax: readInt(env, 'DATABASE_POOL_MAX', 20),

    holdDurationSeconds: readInt(env, 'HOLD_DURATION_SECONDS', 600),
    paymentTimeoutSeconds: readInt(env, 'PAYMENT_TIMEOUT_SECONDS', 480),
    paymentSafetyMarginSeconds: readInt(env, 'PAYMENT_SAFETY_MARGIN_SECONDS', 60),
    minPaymentWindowSeconds: readInt(env, 'MIN_PAYMENT_WINDOW_SECONDS', 120),

    kycReserveCacheMaxAgeSeconds: readInt(env, 'KYC_RESERVE_CACHE_MAX_AGE_SECONDS', 300),
    kycFallbackMaxAgeSeconds: readInt(env, 'KYC_FALLBACK_MAX_AGE_SECONDS', 86400),
    kycTimeoutMs: readInt(env, 'KYC_TIMEOUT_MS', 300),

    workersEnabled: readBool(env, 'WORKERS_ENABLED', true),
    expiryWorkerIntervalMs: readInt(env, 'EXPIRY_WORKER_INTERVAL_MS', 5000),
    paymentPollIntervalMs: readInt(env, 'PAYMENT_POLL_INTERVAL_MS', 15000),
    outboxDispatchIntervalMs: readInt(env, 'OUTBOX_DISPATCH_INTERVAL_MS', 1000),
    reconciliationIntervalMs: readInt(env, 'RECONCILIATION_INTERVAL_MS', 60000),

    webhookSecret: env.WEBHOOK_SECRET ?? 'dev-secret',
  };
}
