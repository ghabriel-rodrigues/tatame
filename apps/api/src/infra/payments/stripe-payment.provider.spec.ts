import Stripe from 'stripe';
import { validateEnv } from '../config/app-config.js';
import type { ChargeIntent } from './payment-provider.port.js';
import { StripePaymentProvider } from './stripe-payment.provider.js';

const secretKey = 'sk_test_fixture';
const webhookSecret = 'whsec_TatameFixture';
const liveKey = 'sk_live_fixture';
const attemptId = 'b9425a72-bff5-4678-ab22-af2a66265bb8';
const tenantId = '3b001174-f37d-4f2e-a80f-c2764b6d7e12';
const chargeId = '51123bad-3001-46fb-b659-fc62caf94645';
const destinationAccountId = 'acct_TatameFixture';
const providerPaymentId = 'pi_TatameFixture';
const pixCode = 'synthetic-pix-provider-payload';
const expires = 1_900_000_000;

const original = {
  tenantId,
  chargeId,
  amountCents: 10_000,
  currency: 'BRL',
  dueDate: '2030-01-01',
  stripe: {
    attemptId,
    destinationAccountId,
    applicationFeeCents: 230,
    payerName: 'Sandbox payer',
    payerEmail: 'payer@example.com',
  },
} satisfies ChargeIntent;

const metadata = {
  tatame_flow: 'membership_pix_v1',
  tatame_attempt_id: attemptId,
  tatame_tenant_id: tenantId,
  tatame_charge_id: chargeId,
};

function payment(overrides: Partial<Stripe.PaymentIntent> = {}) {
  return {
    id: providerPaymentId,
    object: 'payment_intent',
    status: 'requires_action',
    livemode: false,
    amount: original.amountCents,
    amount_received: 0,
    currency: 'brl',
    payment_method_types: ['pix'],
    application_fee_amount: original.stripe.applicationFeeCents,
    transfer_data: { destination: destinationAccountId },
    metadata,
    next_action: {
      type: 'pix_display_qr_code',
      pix_display_qr_code: {
        data: pixCode,
        expires_at: expires,
      },
    },
    ...overrides,
  } as Stripe.Response<Stripe.PaymentIntent>;
}

function fixture() {
  const stripe = new Stripe(secretKey);
  const provider = new StripePaymentProvider(
    secretKey,
    webhookSecret,
    'test',
    stripe,
  );
  const parse = (
    event: Record<string, unknown>,
    afterSign?: (value: string) => string,
  ) => {
    const payload = JSON.stringify(event);
    const signature = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: webhookSecret,
      timestamp: Math.floor(Date.now() / 1000),
    });
    return provider.verifyAndParseWebhook(
      Buffer.from(afterSign ? afterSign(payload) : payload),
      signature,
    );
  };
  return { stripe, provider, parse };
}

function event(
  type: string,
  intent: Stripe.PaymentIntent,
  extras: Record<string, unknown> = {},
) {
  return {
    id: 'evt_TatameFixture',
    type,
    livemode: false,
    created: 1_890_000_000,
    data: { object: intent },
    ...extras,
  };
}

describe('Stripe Pix provider', () => {
  it('confirms a BRL destination intent and returns the identical provider QR and copy code', async () => {
    const { stripe, provider } = fixture();
    const create = vi
      .spyOn(stripe.paymentIntents, 'create')
      .mockResolvedValue(payment());

    await expect(provider.createPixCharge(original)).resolves.toEqual({
      providerPaymentId,
      qrPayload: pixCode,
      copiaECola: pixCode,
      expiresAt: new Date(expires * 1000).toISOString(),
    });
    expect(create).toHaveBeenCalledWith(
      {
        amount: original.amountCents,
        currency: 'brl',
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        payment_method_data: {
          type: 'pix',
          billing_details: {
            name: 'Sandbox payer',
            email: 'payer@example.com',
          },
        },
        confirm: true,
        transfer_data: { destination: destinationAccountId },
        application_fee_amount: 230,
        metadata,
      },
      { idempotencyKey: `tatame-pix-${attemptId}` },
    );
  });

  it('rejects a QR response whose mode or destination does not match the attempt', async () => {
    const { stripe, provider } = fixture();
    const create = vi
      .spyOn(stripe.paymentIntents, 'create')
      .mockResolvedValueOnce(payment({ livemode: true }))
      .mockResolvedValueOnce(
        payment({ transfer_data: { destination: 'acct_Wrong' } }),
      );

    await expect(provider.createPixCharge(original)).rejects.toMatchObject({
      status: 503,
    });
    await expect(provider.createPixCharge(original)).rejects.toMatchObject({
      status: 503,
    });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('uses an explicit full transfer for a zero platform fee', async () => {
    const { stripe, provider } = fixture();
    const create = vi.spyOn(stripe.paymentIntents, 'create').mockResolvedValue(
      payment({
        application_fee_amount: null,
        transfer_data: {
          destination: destinationAccountId,
          amount: original.amountCents,
        },
      }),
    );
    await provider.createPixCharge({
      ...original,
      stripe: { ...original.stripe, applicationFeeCents: 0 },
    });
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      transfer_data: {
        destination: destinationAccountId,
        amount: original.amountCents,
      },
    });
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty(
      'application_fee_amount',
    );
  });

  it('keeps provider diagnostics out of the payment error', async () => {
    const { stripe, provider } = fixture();
    vi.spyOn(stripe.paymentIntents, 'create').mockRejectedValue(
      new Error('private provider diagnostic'),
    );

    await expect(provider.createPixCharge(original)).rejects.toMatchObject({
      status: 503,
      response: { detail: 'Stripe Pix is temporarily unavailable' },
    });
  });

  it('requests cancellation only for the owned pending intent and waits for confirmed cancellation', async () => {
    const { stripe, provider } = fixture();
    vi.spyOn(stripe.paymentIntents, 'retrieve')
      .mockResolvedValueOnce(payment({ status: 'processing' }))
      .mockResolvedValueOnce(payment())
      .mockResolvedValueOnce(payment({ status: 'canceled' }));
    const cancel = vi
      .spyOn(stripe.paymentIntents, 'cancel')
      .mockResolvedValue(payment({ status: 'canceled' }));

    await expect(provider.cancelPixCharge(providerPaymentId)).resolves.toBe(
      false,
    );
    expect(cancel).not.toHaveBeenCalled();
    await expect(provider.cancelPixCharge(providerPaymentId)).resolves.toBe(
      true,
    );
    expect(cancel).toHaveBeenCalledOnce();
    await expect(provider.cancelPixCharge(providerPaymentId)).resolves.toBe(
      true,
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('normalizes signed success and cancellation while retaining the matching fields', async () => {
    const { parse } = fixture();
    const stripe = {
      eventId: 'evt_TatameFixture',
      chargeId,
      paymentId: attemptId,
      amountCents: original.amountCents,
      destinationAccountId,
      currency: 'BRL',
    };
    const succeeded = payment({
      status: 'succeeded',
      amount_received: original.amountCents,
    });

    await expect(
      parse(event('payment_intent.succeeded', succeeded)),
    ).resolves.toEqual([
      {
        type: 'payment.succeeded',
        provider: 'stripe',
        tenantId,
        providerPaymentId,
        paidAt: new Date(1_890_000_000 * 1000).toISOString(),
        stripe,
      },
    ]);
    await expect(
      parse(event('payment_intent.canceled', payment({ status: 'canceled' }))),
    ).resolves.toEqual([
      {
        type: 'payment.failed',
        provider: 'stripe',
        tenantId,
        providerPaymentId,
        reason: 'canceled',
        stripe,
      },
    ]);
  });

  it('ignores unrelated and nonterminal events and refuses mismatched or altered managed events', async () => {
    const { parse } = fixture();
    const intent = payment({
      status: 'succeeded',
      amount_received: original.amountCents,
    });
    const succeeded = event('payment_intent.succeeded', intent);

    await expect(
      parse(event('payment_intent.payment_failed', payment())),
    ).resolves.toEqual([]);
    await expect(
      parse(event('payment_intent.succeeded', payment({ metadata: {} }))),
    ).resolves.toEqual([]);
    await expect(
      parse({ ...succeeded, account: 'acct_ConnectedOrigin' }),
    ).resolves.toEqual([]);
    await expect(parse({ ...succeeded, livemode: true })).rejects.toThrow(
      'Invalid Stripe Pix event',
    );
    await expect(
      parse(
        event(
          'payment_intent.succeeded',
          payment({ status: 'succeeded', amount_received: 10 }),
        ),
      ),
    ).rejects.toThrow('Invalid Stripe Pix event');
    await expect(
      parse(succeeded, (raw) => raw.replace(providerPaymentId, 'pi_Changed')),
    ).rejects.toThrow();
  });

  it('verifies the paid method when the intent allows multiple methods', async () => {
    const { stripe, parse } = fixture();
    const id = 'pm_TatameFixture';
    const retrieve = vi.spyOn(stripe.paymentMethods, 'retrieve');
    const details = (type: Stripe.PaymentMethod.Type) =>
      ({ id, type, livemode: false }) as Stripe.Response<Stripe.PaymentMethod>;
    const succeeded = event(
      'payment_intent.succeeded',
      payment({
        status: 'succeeded',
        amount_received: original.amountCents,
        payment_method_types: ['card', 'pix'],
        payment_method: id,
      }),
    );

    retrieve.mockResolvedValueOnce(details('card'));
    await expect(parse(succeeded)).rejects.toThrow('Invalid Stripe Pix event');
    retrieve.mockRejectedValueOnce(new Error('private provider diagnostic'));
    await expect(parse(succeeded)).rejects.toMatchObject({ status: 503 });
    retrieve.mockResolvedValueOnce(details('pix'));
    await expect(parse(succeeded)).resolves.toMatchObject([
      { type: 'payment.succeeded' },
    ]);
    expect(retrieve).toHaveBeenCalledWith(id);
  });
});

describe('Stripe environment configuration', () => {
  const base = {
    DATABASE_URL: 'postgresql://localhost:5432/test',
    JWT_ACCESS_SECRET: 'sandbox-signing-material',
    PAYMENTS_PROVIDER: 'stripe',
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_SECRET_KEY: secretKey,
  };

  it('defaults to test and requires an explicit production live configuration', () => {
    expect(validateEnv(base).STRIPE_MODE).toBe('test');
    expect(() => validateEnv({ ...base, STRIPE_SECRET_KEY: liveKey })).toThrow(
      'STRIPE_SECRET_KEY',
    );
    expect(() =>
      validateEnv({
        ...base,
        STRIPE_MODE: 'live',
        STRIPE_SECRET_KEY: liveKey,
      }),
    ).toThrow('NODE_ENV=production');
    expect(
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        STRIPE_MODE: 'live',
        STRIPE_SECRET_KEY: liveKey,
      }).STRIPE_MODE,
    ).toBe('live');
  });
});
