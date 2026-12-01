export type KycStatus = 'verified' | 'pending' | 'rejected';
export type RiskTier = 'low' | 'medium' | 'high';

export interface KycResult {
  kycStatus: KycStatus;
  riskTier: RiskTier;
}

/**
 * The external KYC service. It may be slow or unavailable; callers apply a
 * timeout and a cache fallback (see EligibilityService).
 */
export interface KycClient {
  getEligibility(userId: string): Promise<KycResult>;
}

/** Injection token for the KycClient implementation. */
export const KYC_CLIENT = Symbol('KYC_CLIENT');
