import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  RawBodyRequest,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { PaymentWebhookDto } from './dto/payment-webhook.dto';
import { WebhookSignatureGuard } from './webhook-signature.guard';
import { WebhooksService } from './webhooks.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  /** Provider callback. Duplicates and late callbacks also get 200 so the provider stops retrying. */
  @Post('payments')
  @HttpCode(HttpStatus.OK)
  @UseGuards(WebhookSignatureGuard)
  handlePaymentWebhook(@Body() dto: PaymentWebhookDto, @Req() request: RawBodyRequest<Request>) {
    // The signature guard has already checked these exact bytes; they are
    // stored as received, including any fields the DTO does not use.
    const rawPayload = request.rawBody?.toString('utf8') ?? JSON.stringify(dto);
    return this.webhooks.handlePaymentWebhook(dto, rawPayload);
  }
}
