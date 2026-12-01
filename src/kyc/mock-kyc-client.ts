import { Injectable } from '@nestjs/common';
import { SEED_USERS } from '../database/seed-data';
import { KycClient, KycResult } from './kyc-client';

/**
 * In-memory stand-in for the KYC service. Tests configure latency, outages and
 * per-user answers. Users without an explicit answer get the default answer.
 */
@Injectable()
export class MockKycClient implements KycClient {
  private readonly results = new Map<string, KycResult>();
  private defaultResult: KycResult = { kycStatus: 'verified', riskTier: 'low' };
  private latencyMs = 0;
  private unavailable = false;
  public callCount = 0;

  constructor() {
    for (const user of SEED_USERS) {
      this.results.set(user.id, { kycStatus: user.kycStatus, riskTier: user.riskTier });
    }
  }

  async getEligibility(userId: string): Promise<KycResult> {
    this.callCount++;
    if (this.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs).unref());
    }
    if (this.unavailable) {
      throw new Error('KYC service unavailable');
    }
    return this.results.get(userId) ?? this.defaultResult;
  }

  setResult(userId: string, result: KycResult): void {
    this.results.set(userId, result);
  }

  setDefaultResult(result: KycResult): void {
    this.defaultResult = result;
  }

  setLatencyMs(latencyMs: number): void {
    this.latencyMs = latencyMs;
  }

  setUnavailable(unavailable: boolean): void {
    this.unavailable = unavailable;
  }

  reset(): void {
    this.results.clear();
    this.defaultResult = { kycStatus: 'verified', riskTier: 'low' };
    this.latencyMs = 0;
    this.unavailable = false;
    this.callCount = 0;
  }
}
