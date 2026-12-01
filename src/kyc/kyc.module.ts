import { Module } from '@nestjs/common';
import { EligibilityService } from './eligibility.service';
import { KYC_CLIENT } from './kyc-client';
import { MockKycClient } from './mock-kyc-client';

@Module({
  providers: [
    MockKycClient,
    // Swap this binding for a real HTTP client in production.
    { provide: KYC_CLIENT, useExisting: MockKycClient },
    EligibilityService,
  ],
  exports: [EligibilityService, MockKycClient],
})
export class KycModule {}
