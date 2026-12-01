import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { FinalProviderStatus } from '../payment-events';

/** Body of a payment provider callback. */
export class PaymentWebhookDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  eventId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  providerPaymentId!: string;

  @IsIn(['paid', 'failed', 'expired'])
  status!: FinalProviderStatus;
}
