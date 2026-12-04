import {
  Controller,
  Headers,
  HttpCode,
  Inject,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../../../common/decorators.js';
import {
  ErrorCodes,
  ProblemException,
  problem,
} from '../../../common/problem.js';
import {
  PAYMENT_PROVIDER_PORT,
  type PaymentProviderPort,
} from '../../../infra/payments/payment-provider.port.js';
import { ProviderEventsService } from '../services/provider-events.service.js';

@ApiExcludeController()
@Controller('billing/webhooks')
export class StripeWebhookController {
  constructor(
    @Inject(PAYMENT_PROVIDER_PORT)
    private readonly provider: PaymentProviderPort,
    private readonly events: ProviderEventsService,
  ) {}

  @Public()
  @Post('stripe')
  @HttpCode(200)
  async receive(
    @Req() request: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string | undefined,
  ): Promise<{ received: true }> {
    if (this.provider.name !== 'stripe') {
      throw problem(404, ErrorCodes.NOT_FOUND, 'Not found');
    }

    if (!request.rawBody || typeof signature !== 'string' || !signature) {
      throw problem(
        400,
        ErrorCodes.VALIDATION_FAILED,
        'Invalid Stripe webhook',
      );
    }

    let events;
    try {
      events = await this.provider.verifyAndParseWebhook(
        request.rawBody,
        signature,
      );
    } catch (error) {
      if (error instanceof ProblemException) throw error;
      throw problem(
        400,
        ErrorCodes.VALIDATION_FAILED,
        'Invalid Stripe webhook',
      );
    }

    for (const event of events) {
      await this.events.handleStripeWebhookEvent(event);
    }

    return { received: true };
  }
}
