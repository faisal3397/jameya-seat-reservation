import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { DomainError } from '../common/errors/domain-error';
import { ErrorCode } from '../common/errors/error-codes';
import { DatabaseService } from '../database/database.service';
import { KYC_CLIENT, KycClient, KycResult, KycStatus, RiskTier } from './kyc-client';
import { isRiskTierAllowed } from './risk-tier';

interface CachedEligibilityRow {
  kyc_status: KycStatus;
  risk_tier: RiskTier;
  /** Seconds since the cached answer was stored, or null if KYC was never called. */
  age_seconds: number | null;
}

/**
 * Decides whether a user may take a seat.
 *
 * The users table caches the KYC service's last answer. Two policies use it:
 * - At reserve time a cached answer younger than KYC_RESERVE_CACHE_MAX_AGE_SECONDS
 *   is good enough; this keeps the hot path fast.
 * - At payment time KYC is always called live, because that is the last point
 *   before money moves.
 * In both cases, if KYC fails or times out, a cached answer younger than
 * KYC_FALLBACK_MAX_AGE_SECONDS is accepted; otherwise KYC_UNAVAILABLE.
 *
 * These methods must be called OUTSIDE any database transaction: they may make
 * a network call, and no row lock may be held while waiting on the network.
 */
@Injectable()
export class EligibilityService {
  private readonly logger = new Logger(EligibilityService.name);

  constructor(
    private readonly db: DatabaseService,
    @Inject(KYC_CLIENT) private readonly kycClient: KycClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async assertEligibleForReservation(userId: string, seatMaxRiskTier: RiskTier): Promise<void> {
    const cached = await this.loadCached(userId);
    const isFresh =
      cached.age_seconds !== null && cached.age_seconds < this.config.kycReserveCacheMaxAgeSeconds;
    const result = isFresh ? toResult(cached) : await this.callKycWithFallback(userId, cached);
    this.assertAllowed(result, seatMaxRiskTier);
  }

  async assertEligibleForPayment(userId: string, seatMaxRiskTier: RiskTier): Promise<void> {
    const cached = await this.loadCached(userId);
    const result = await this.callKycWithFallback(userId, cached);
    this.assertAllowed(result, seatMaxRiskTier);
  }

  private async callKycWithFallback(
    userId: string,
    cached: CachedEligibilityRow,
  ): Promise<KycResult> {
    try {
      const live = await this.callKycWithTimeout(userId);
      await this.db.query(
        `UPDATE users
         SET kyc_status = $2, risk_tier = $3, eligibility_checked_at = now(), updated_at = now()
         WHERE id = $1`,
        [userId, live.kycStatus, live.riskTier],
      );
      return live;
    } catch (error) {
      const canFallBack =
        cached.age_seconds !== null && cached.age_seconds < this.config.kycFallbackMaxAgeSeconds;
      if (canFallBack) {
        this.logger.warn(
          `KYC call failed for user ${userId}; using cached answer (${Math.round(cached.age_seconds ?? 0)}s old): ${(error as Error).message}`,
        );
        return toResult(cached);
      }
      this.logger.warn(`KYC call failed for user ${userId} and no usable cached answer`);
      throw new DomainError(
        ErrorCode.KYC_UNAVAILABLE,
        'Eligibility check is temporarily unavailable',
      );
    }
  }

  private async callKycWithTimeout(userId: string): Promise<KycResult> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`KYC call timed out after ${this.config.kycTimeoutMs}ms`)),
        this.config.kycTimeoutMs,
      );
    });
    try {
      return await Promise.race([this.kycClient.getEligibility(userId), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async loadCached(userId: string): Promise<CachedEligibilityRow> {
    const rows = await this.db.query<CachedEligibilityRow>(
      `SELECT kyc_status, risk_tier,
              EXTRACT(EPOCH FROM now() - eligibility_checked_at)::float8 AS age_seconds
       FROM users WHERE id = $1`,
      [userId],
    );
    if (rows.length === 0) {
      throw new DomainError(ErrorCode.UNAUTHENTICATED, 'Unknown user');
    }
    return rows[0];
  }

  private assertAllowed(result: KycResult, seatMaxRiskTier: RiskTier): void {
    if (result.kycStatus !== 'verified') {
      throw new DomainError(ErrorCode.NOT_ELIGIBLE, 'KYC verification is not complete');
    }
    if (!isRiskTierAllowed(result.riskTier, seatMaxRiskTier)) {
      throw new DomainError(
        ErrorCode.NOT_ELIGIBLE,
        'This seat is not available for your risk tier',
      );
    }
  }
}

function toResult(row: CachedEligibilityRow): KycResult {
  return { kycStatus: row.kyc_status, riskTier: row.risk_tier };
}
