import { KycStatus, RiskTier } from '../kyc/kyc-client';

/**
 * Fixed ids so the README examples and the mock KYC client can refer to the
 * seeded rows.
 */
export const SEED_JAMEYA_ID = '11111111-1111-4111-8111-111111111111';

export interface SeedUser {
  id: string;
  name: string;
  kycStatus: KycStatus;
  riskTier: RiskTier;
}

export const SEED_USERS: SeedUser[] = [
  {
    id: '22222222-2222-4222-8222-000000000001',
    name: 'Verified, low risk',
    kycStatus: 'verified',
    riskTier: 'low',
  },
  {
    id: '22222222-2222-4222-8222-000000000002',
    name: 'Verified, medium risk',
    kycStatus: 'verified',
    riskTier: 'medium',
  },
  {
    id: '22222222-2222-4222-8222-000000000003',
    name: 'Verified, high risk',
    kycStatus: 'verified',
    riskTier: 'high',
  },
  {
    id: '22222222-2222-4222-8222-000000000004',
    name: 'KYC pending',
    kycStatus: 'pending',
    riskTier: 'low',
  },
  {
    id: '22222222-2222-4222-8222-000000000005',
    name: 'KYC rejected',
    kycStatus: 'rejected',
    riskTier: 'low',
  },
];

export const SEED_SEAT_COUNT = 12;

/**
 * Seat n pays out in month n. Earlier payout is worth more to the member, so
 * the joining fee decreases from the first seat to the last, and early seats
 * are restricted to low-risk members.
 */
export function seedSeatJoiningFee(seatNumber: number): string {
  return (650 - seatNumber * 50).toFixed(2);
}

export function seedSeatMaxRiskTier(seatNumber: number): RiskTier {
  if (seatNumber <= 4) {
    return 'low';
  }
  return seatNumber <= 8 ? 'medium' : 'high';
}
