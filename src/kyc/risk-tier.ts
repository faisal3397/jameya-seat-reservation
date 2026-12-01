import { RiskTier } from './kyc-client';

const RISK_RANK: Record<RiskTier, number> = { low: 1, medium: 2, high: 3 };

/** A user may take a seat if their risk tier does not exceed the seat's max_risk_tier. */
export function isRiskTierAllowed(userTier: RiskTier, seatMaxTier: RiskTier): boolean {
  return RISK_RANK[userTier] <= RISK_RANK[seatMaxTier];
}
