import Stripe from 'stripe';
import { ErrorCodes, problem } from '../../common/problem.js';
import type {
  ChargeIntent,
  PaymentProviderPort,
  PixChargeResult,
  ProviderEvent,
} from './payment-provider.port.js';

const flow = 'membership_pix_v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const accountId = /^acct_[A-Za-z0-9]+$/;
const intentId = /^pi_[A-Za-z0-9]+$/;
const eventId = /^evt_[A-Za-z0-9]+$/;

function destinationOf(intent: Stripe.PaymentIntent): string | undefined {
  const destination = intent.transfer_data?.destination;
  return typeof destination === 'string' ? destination : destination?.id;
}

function supportsPix(intent: Stripe.PaymentIntent): boolean {
  return (
    Array.isArray(intent.payment_method_types) &&
    intent.payment_method_types.includes('pix')
  );
}

function isoInstant(unixSeconds: number | undefined): string | null {
  if (
    typeof unixSeconds !== 'number' ||
    !Number.isSafeInteger(unixSeconds) ||
    unixSeconds <= 0
  )
    return null;
  const date = new Date(unixSeconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function unavailable() {
  return problem(
    503,
    ErrorCodes.INTERNAL,
    'Stripe Pix is temporarily unavailable',
  );
}

export class StripePaymentProvider implements PaymentProviderPort {
  readonly name = 'stripe' as const;
  private readonly stripe: Stripe;
  private readonly liveMode: boolean;

  constructor(
    secretKey: string,
    private readonly webhookSecret: string,
    mode: 'test' | 'live' = 'test',
    stripe?: Stripe,
  ) {
    this.liveMode = mode === 'live';
    this.stripe =
      stripe ??
      new Stripe(secretKey, {
        timeout: 4_000,
        maxNetworkRetries: 0,
      });
  }

  async createPixCharge(intent: ChargeIntent): Promise<PixChargeResult> {
    const attempt = intent.stripe;
    if (
      !attempt ||
      !uuid.test(attempt.attemptId) ||
      !uuid.test(intent.tenantId) ||
      !uuid.test(intent.chargeId) ||
      !accountId.test(attempt.destinationAccountId) ||
      !attempt.payerName.trim() ||
      !attempt.payerEmail.trim() ||
      intent.currency.toUpperCase() !== 'BRL' ||
      !Number.isSafeInteger(intent.amountCents) ||
      intent.amountCents <= 0 ||
      !Number.isSafeInteger(attempt.applicationFeeCents) ||
      attempt.applicationFeeCents < 0 ||
      attempt.applicationFeeCents > intent.amountCents
    ) {
      throw problem(
        422,
        ErrorCodes.VALIDATION_FAILED,
        'Invalid Stripe Pix payment details',
      );
    }

    let payment: Stripe.PaymentIntent;
    try {
      // An explicit full transfer keeps a zero fee independent of Dashboard pricing.
      const destination = { destination: attempt.destinationAccountId };
      const fundsFlow =
        attempt.applicationFeeCents === 0
          ? { transfer_data: { ...destination, amount: intent.amountCents } }
          : {
              transfer_data: destination,
              application_fee_amount: attempt.applicationFeeCents,
            };
      payment = await this.stripe.paymentIntents.create(
        {
          amount: intent.amountCents,
          currency: 'brl',
          automatic_payment_methods: {
            enabled: true,
            allow_redirects: 'never',
          },
          payment_method_data: {
            type: 'pix',
            billing_details: {
              name: attempt.payerName,
              email: attempt.payerEmail,
            },
          },
          confirm: true,
          ...fundsFlow,
          metadata: {
            tatame_flow: flow,
            tatame_attempt_id: attempt.attemptId,
            tatame_tenant_id: intent.tenantId,
            tatame_charge_id: intent.chargeId,
          },
        },
        { idempotencyKey: `tatame-pix-${attempt.attemptId}` },
      );
    } catch {
      throw unavailable();
    }

    const nextAction = payment?.next_action;
    const qr =
      nextAction?.type === 'pix_display_qr_code'
        ? nextAction.pix_display_qr_code
        : undefined;
    const expiresAt = qr && isoInstant(qr.expires_at);
    if (
      payment?.object !== 'payment_intent' ||
      !intentId.test(payment.id) ||
      !supportsPix(payment) ||
      payment.status !== 'requires_action' ||
      payment.livemode !== this.liveMode ||
      payment.amount !== intent.amountCents ||
      payment.currency !== 'brl' ||
      destinationOf(payment) !== attempt.destinationAccountId ||
      (payment.application_fee_amount ?? 0) !== attempt.applicationFeeCents ||
      (attempt.applicationFeeCents === 0 &&
        payment.transfer_data?.amount !== intent.amountCents) ||
      typeof qr?.data !== 'string' ||
      !qr.data.trim() ||
      !expiresAt
    ) {
      throw unavailable();
    }
    return {
      providerPaymentId: payment.id,
      qrPayload: qr.data,
      copiaECola: qr.data,
      expiresAt,
    };
  }

  async cancelPixCharge(providerPaymentId: string): Promise<boolean> {
    if (!intentId.test(providerPaymentId)) return false;
    try {
      const payment =
        await this.stripe.paymentIntents.retrieve(providerPaymentId);
      if (!this.isManagedPix(payment, providerPaymentId)) return false;
      if (payment.status === 'canceled') return true;
      if (
        payment.status !== 'requires_action' &&
        payment.status !== 'requires_payment_method' &&
        payment.status !== 'requires_confirmation'
      )
        return false;
      const canceled = await this.stripe.paymentIntents.cancel(
        providerPaymentId,
        {},
        { idempotencyKey: `tatame-pix-cancel-${providerPaymentId}` },
      );
      return (
        this.isManagedPix(canceled, providerPaymentId) &&
        canceled.status === 'canceled'
      );
    } catch {
      throw unavailable();
    }
  }

  private isManagedPix(intent: Stripe.PaymentIntent, id: string): boolean {
    return (
      intent.object === 'payment_intent' &&
      intent.id === id &&
      intent.metadata?.tatame_flow === flow &&
      intent.livemode === this.liveMode &&
      supportsPix(intent)
    );
  }

  async createBoletoCharge(): Promise<never> {
    this.unsupported();
  }

  async createCardCharge(): Promise<never> {
    this.unsupported();
  }

  async createMandate(): Promise<never> {
    this.unsupported();
  }

  async cancelMandate(): Promise<never> {
    this.unsupported();
  }

  async refund(): Promise<never> {
    this.unsupported();
  }

  private unsupported(): never {
    throw problem(
      422,
      ErrorCodes.VALIDATION_FAILED,
      'This operation is unavailable with Stripe Pix',
    );
  }

  async verifyAndParseWebhook(
    rawBody: Buffer,
    signature: string,
  ): Promise<ProviderEvent[]> {
    const event = this.stripe.webhooks.constructEvent(
      rawBody,
      signature,
      this.webhookSecret,
    );
    // Destination charges originate on the platform account.
    if (
      event.account ||
      (event.type !== 'payment_intent.succeeded' &&
        event.type !== 'payment_intent.canceled')
    )
      return [];

    const intent = event.data.object;
    const metadata = intent.metadata;
    if (metadata?.tatame_flow !== flow) return [];

    const succeeded = event.type === 'payment_intent.succeeded';
    const destinationAccountId = destinationOf(intent);
    const eventCreated = isoInstant(event.created);
    if (
      !this.isManagedPix(intent, intent.id) ||
      event.livemode !== this.liveMode ||
      !intentId.test(intent.id) ||
      !eventId.test(event.id) ||
      !uuid.test(metadata.tatame_attempt_id ?? '') ||
      !uuid.test(metadata.tatame_tenant_id ?? '') ||
      !uuid.test(metadata.tatame_charge_id ?? '') ||
      !destinationAccountId ||
      !accountId.test(destinationAccountId) ||
      intent.currency !== 'brl' ||
      !Number.isSafeInteger(intent.amount) ||
      intent.amount <= 0 ||
      !eventCreated ||
      (succeeded
        ? intent.status !== 'succeeded' ||
          intent.amount_received !== intent.amount
        : intent.status !== 'canceled')
    ) {
      throw new Error('Invalid Stripe Pix event');
    }
    if (succeeded && !(await this.wasPaidWithPix(intent))) {
      throw new Error('Invalid Stripe Pix event');
    }

    const shared = {
      provider: this.name,
      tenantId: metadata.tatame_tenant_id,
      providerPaymentId: intent.id,
      stripe: {
        eventId: event.id,
        paymentId: metadata.tatame_attempt_id,
        chargeId: metadata.tatame_charge_id,
        destinationAccountId,
        amountCents: intent.amount,
        currency: 'BRL',
      },
    };
    return succeeded
      ? [{ ...shared, type: 'payment.succeeded', paidAt: eventCreated }]
      : [{ ...shared, type: 'payment.failed', reason: 'canceled' }];
  }

  private async wasPaidWithPix(intent: Stripe.PaymentIntent): Promise<boolean> {
    const method = intent.payment_method;
    if (method && typeof method !== 'string') return method.type === 'pix';
    if (intent.payment_method_types.length === 1) return true;
    if (!method || !/^pm_[A-Za-z0-9]+$/.test(method)) return false;

    try {
      const confirmed = await this.stripe.paymentMethods.retrieve(method);
      return (
        confirmed.id === method &&
        confirmed.type === 'pix' &&
        confirmed.livemode === this.liveMode
      );
    } catch {
      throw unavailable();
    }
  }
}
