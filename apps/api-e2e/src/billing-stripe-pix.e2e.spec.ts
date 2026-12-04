import { EventEmitter2 } from '@nestjs/event-emitter';
import { BILLING_CHARGE_PAID, StripePaymentProvider } from '@org/api';
import { academies, charges, payments, withPlatform } from '@tatame/db';
import { eq, sql } from 'drizzle-orm';
import Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, createTestApp, type TestApp } from './support/test-app.js';

const secretKey = 'sk_test_fixture';
const signingSecret = 'whsec_TatameFixture';
const destination = 'acct_TatameFixture';
const pixCopy = '000201010212-TATAME-SANDBOX-FIXTURE-NOT-PAYABLE';

type FixtureIntent = {
  id: string;
  object: 'payment_intent';
  status: 'requires_action' | 'canceled' | 'succeeded';
  amount: number;
  amount_received: number;
  currency: string;
  livemode: false;
  payment_method: string;
  payment_method_types: ['card', 'pix'];
  metadata: Record<string, string>;
  transfer_data: { destination: string; amount?: number };
  application_fee_amount: number | null;
  next_action: {
    type: 'pix_display_qr_code';
    pix_display_qr_code: { data: string; expires_at: number };
  } | null;
};

describe('billing: Stripe Pix wallet through receipt', () => {
  let app: TestApp;
  let stripe: Stripe;
  let accessToken: string;
  let tenantId: string;
  let chargeId: string;
  let recoveryChargeId: string;
  let smallChargeId: string;
  let dropNextResponse = false;
  let cancellationUnconfirmed = false;
  const postedKeys: string[] = [];
  const intentByKey = new Map<string, FixtureIntent>();
  const paidEvents: unknown[] = [];

  beforeAll(async () => {
    stripe = new Stripe(secretKey, {
      maxNetworkRetries: 0,
      httpClient: Stripe.createFetchHttpClient(async (url, request) => {
        const path = new URL(
          typeof url === 'string' || url instanceof URL ? url : url.url,
        ).pathname;
        if (request?.method === 'POST' && path === '/v1/payment_intents') {
          const key = new Headers(request.headers).get('Idempotency-Key');
          expect(key).toBeTruthy();
          postedKeys.push(key!);
          let intent = intentByKey.get(key!);
          if (!intent) {
            const body = new URLSearchParams(String(request.body));
            expect(Object.fromEntries(body)).toMatchObject({
              amount: '18000',
              currency: 'brl',
              confirm: 'true',
              'transfer_data[destination]': destination,
              'automatic_payment_methods[enabled]': 'true',
              'automatic_payment_methods[allow_redirects]': 'never',
              'payment_method_data[type]': 'pix',
              'metadata[tatame_tenant_id]': tenantId,
            });
            expect(body.has('payment_method_types[0]')).toBe(false);
            expect([chargeId, recoveryChargeId]).toContain(
              body.get('metadata[tatame_charge_id]'),
            );
            const metadata = Object.fromEntries(
              [...body].flatMap(([field, value]) => {
                const name = /^metadata\[([^\]]+)\]$/.exec(field)?.[1];
                return name ? [[name, value]] : [];
              }),
            );
            intent = {
              id: `pi_tatamefixture${intentByKey.size + 1}`,
              object: 'payment_intent',
              status: 'requires_action',
              amount: Number(body.get('amount')),
              amount_received: 0,
              currency: 'brl',
              livemode: false,
              payment_method: 'pm_TatamePixFixture',
              payment_method_types: ['card', 'pix'],
              metadata,
              application_fee_amount: body.has('application_fee_amount')
                ? Number(body.get('application_fee_amount'))
                : null,
              transfer_data: {
                destination,
                ...(body.has('transfer_data[amount]') && {
                  amount: Number(body.get('transfer_data[amount]')),
                }),
              },
              next_action: {
                type: 'pix_display_qr_code',
                pix_display_qr_code: {
                  data: pixCopy,
                  expires_at: Math.floor(Date.now() / 1000) + 3600,
                },
              },
            };
            intentByKey.set(key!, intent);
          }
          if (dropNextResponse) {
            dropNextResponse = false;
            throw new Error(
              'Synthetic connection lost after Stripe accepted the request',
            );
          }
          return Response.json(intent);
        }

        if (
          request?.method === 'GET' &&
          path === '/v1/payment_methods/pm_TatamePixFixture'
        ) {
          return Response.json({
            id: 'pm_TatamePixFixture',
            object: 'payment_method',
            type: 'pix',
            livemode: false,
          });
        }

        const intent = [...intentByKey.values()].find((value) =>
          path.startsWith(`/v1/payment_intents/${value.id}`),
        );
        if (intent && request?.method === 'GET') return Response.json(intent);
        if (intent && request?.method === 'POST' && path.endsWith('/cancel')) {
          if (cancellationUnconfirmed)
            return Response.json({ ...intent, status: 'processing' });
          intent.status = 'canceled';
          return Response.json(intent);
        }
        throw new Error('Unexpected Stripe fixture request');
      }),
    });

    app = await createTestApp({
      env: {
        PAYMENTS_PROVIDER: 'stripe',
        STRIPE_MODE: 'test',
        STRIPE_SECRET_KEY: secretKey,
        STRIPE_WEBHOOK_SECRET: signingSecret,
      },
      paymentProvider: new StripePaymentProvider(
        secretKey,
        signingSecret,
        'test',
        stripe,
      ),
    });
    tenantId = await app.academyIdBySlug('alpha-jj');
    await withPlatform(app.platformDb.db, (tx) =>
      tx
        .update(academies)
        .set({ providerAccountId: destination })
        .where(eq(academies.id, tenantId)),
    );
    accessToken = (await app.login('aluno@tatame.dev')).accessToken;
    const wallet = await app
      .http()
      .get('/v1/aluno/wallet')
      .set(bearer(accessToken));
    expect(wallet.status).toBe(200);
    chargeId = wallet.body.currentCharge.id;
    await withPlatform(app.platformDb.db, async (tx) => {
      const [current] = await tx
        .select()
        .from(charges)
        .where(eq(charges.id, chargeId));
      const planCharge = {
        tenantId: current!.tenantId,
        studentId: current!.studentId,
        guardianId: current!.guardianId,
        academyPlanId: current!.academyPlanId,
        origin: 'plan' as const,
        currency: current!.currency,
      };
      const [recovery, small] = await tx
        .insert(charges)
        .values([
          {
            ...planCharge,
            periodStart: '2035-01-01',
            periodEnd: '2035-01-31',
            dueDate: '2035-01-31',
            amountCents: 18000,
          },
          {
            ...planCharge,
            periodStart: '2035-02-01',
            periodEnd: '2035-02-28',
            dueDate: '2035-02-28',
            amountCents: 49,
          },
        ])
        .returning({ id: charges.id });
      recoveryChargeId = recovery!.id;
      smallChargeId = small!.id;
    });
    app.app
      .get(EventEmitter2)
      .on(BILLING_CHARGE_PAID, (event) => paidEvents.push(event));
  });

  afterAll(async () => {
    await app?.close();
  });

  const pay = (targetChargeId = chargeId) =>
    app
      .http()
      .post(`/v1/aluno/wallet/charges/${targetChargeId}/payments`)
      .set(bearer(accessToken))
      .send({ method: 'pix' });

  const receipt = (id: string) =>
    app
      .http()
      .get(`/v1/billing/payments/${id}/receipt`)
      .set(bearer(accessToken));

  const intentForAttempt = (id: string) =>
    [...intentByKey.values()].find(
      (intent) => intent.metadata.tatame_attempt_id === id,
    )!;

  function webhook(intent: FixtureIntent, eventId: string, signed = true) {
    const payload = JSON.stringify({
      object: 'event',
      id: eventId,
      type:
        intent.status === 'canceled'
          ? 'payment_intent.canceled'
          : 'payment_intent.succeeded',
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: { object: intent },
    });
    const signature = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: signed ? signingSecret : 'whsec_wrong_fixture',
    });
    return app
      .http()
      .post('/v1/billing/webhooks/stripe')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', signature)
      .send(payload);
  }

  it('recovers creation with the same key, returns the exact Pix data and settles once', async () => {
    dropNextResponse = true;
    expect((await pay()).status).toBe(503);
    const [firstIntent] = intentByKey.values();
    const created = await pay();
    expect(created.status).toBe(201);
    expect(postedKeys).toHaveLength(2);
    expect(new Set(postedKeys).size).toBe(1);
    const firstId = created.body.payment.id;
    expect(created.body.payment).toMatchObject({
      provider: 'stripe',
      status: 'pending',
      amountCents: 18000,
      providerData: {
        qrPayload: pixCopy,
        copiaECola: pixCopy,
        expiresAt: new Date(
          firstIntent!.next_action!.pix_display_qr_code.expires_at * 1000,
        ).toISOString(),
      },
    });
    expect(Object.keys(created.body.payment.providerData).sort()).toEqual([
      'copiaECola',
      'expiresAt',
      'qrPayload',
    ]);
    const reused = await pay();
    expect(reused.status).toBe(201);
    expect(reused.body.payment.id).toBe(firstId);
    expect(postedKeys).toHaveLength(2);

    await withPlatform(app.platformDb.db, (tx) =>
      tx
        .update(payments)
        .set({
          providerData: sql`jsonb_set(${payments.providerData}, '{pix,expiresAt}', to_jsonb(${new Date(Date.now() - 1000).toISOString()}::text))`,
        })
        .where(eq(payments.id, firstId)),
    );
    // Keep the attempt's private settlement binding while aging only the UI snapshot.
    cancellationUnconfirmed = true;
    expect((await pay()).status).toBeGreaterThanOrEqual(400);
    expect(intentByKey.size).toBe(1);
    expect(firstIntent?.status).toBe('requires_action');
    cancellationUnconfirmed = false;
    const renewed = await pay();
    expect(renewed.status).toBe(201);
    expect(renewed.body.payment.id).not.toBe(firstId);
    expect(firstIntent?.status).toBe('canceled');
    const id = renewed.body.payment.id;
    expect((await receipt(id)).status).toBe(404);
    expect(
      (
        await app
          .http()
          .post(`/v1/billing/payments/${id}/simulate`)
          .set(bearer(accessToken))
      ).status,
    ).toBe(404);

    const final = [...intentByKey.values()].at(-1)!;
    const paid = {
      ...final,
      status: 'succeeded' as const,
      amount_received: 18000,
    };
    expect((await webhook(paid, 'evt_WrongSignature', false)).status).toBe(400);
    await webhook(
      { ...paid, transfer_data: { destination: 'acct_OtherFixture' } },
      'evt_WrongDestination',
    );
    expect((await receipt(id)).status).toBe(404);

    const delivered = await Promise.all([
      webhook(paid, 'evt_ValidFixture'),
      webhook(paid, 'evt_ValidFixture'),
    ]);
    expect(delivered.map((result) => result.status)).toEqual([200, 200]);
    expect(paidEvents).toHaveLength(1);
    const confirmed = await receipt(id);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.payment.status).toBe('succeeded');
    expect(confirmed.body.charge.status).toBe('paid');
  });

  it('closes an unbound canceled attempt and settles an unbound paid attempt by webhook', async () => {
    const initialPosts = postedKeys.length;
    const initialPaidEvents = paidEvents.length;
    const attempts = () =>
      withPlatform(app.platformDb.db, (tx) =>
        tx
          .select()
          .from(payments)
          .where(eq(payments.chargeId, recoveryChargeId)),
      );

    dropNextResponse = true;
    expect((await pay(recoveryChargeId)).status).toBe(503);
    const [unboundCanceled] = await attempts();
    expect(unboundCanceled?.providerPaymentId).toBeNull();
    const canceled = intentForAttempt(unboundCanceled!.id);
    canceled.status = 'canceled';
    canceled.next_action = null;
    expect((await webhook(canceled, 'evt_CanceledUnbound')).status).toBe(200);
    const [closed] = await attempts();
    expect(closed).toMatchObject({
      status: 'failed',
      providerPaymentId: canceled.id,
      providerData: {
        destinationAccountId: destination,
        applicationFeeCents: expect.any(Number),
        actor: expect.objectContaining({ userId: expect.any(String) }),
      },
    });
    expect(closed?.providerData).not.toHaveProperty('payer');

    dropNextResponse = true;
    expect((await pay(recoveryChargeId)).status).toBe(503);
    const unboundPaid = (await attempts()).find(
      (row) => row.status === 'pending',
    );
    expect(unboundPaid?.providerPaymentId).toBeNull();
    expect(unboundPaid?.providerData).toHaveProperty('payer');
    expect((await receipt(unboundPaid!.id)).status).toBe(404);
    const paid = intentForAttempt(unboundPaid!.id);
    paid.status = 'succeeded';
    paid.amount_received = paid.amount;
    paid.next_action = null;

    await webhook(
      { ...paid, transfer_data: { destination: 'acct_OtherFixture' } },
      'evt_WrongUnboundDestination',
    );
    expect(
      (await attempts()).find((row) => row.id === unboundPaid!.id),
    ).toMatchObject({ status: 'pending', providerPaymentId: null });
    const delivered = await Promise.all([
      webhook(paid, 'evt_PaidUnbound'),
      webhook(paid, 'evt_PaidUnbound'),
    ]);
    expect(delivered.map((result) => result.status)).toEqual([200, 200]);
    expect(postedKeys).toHaveLength(initialPosts + 2);
    expect(paidEvents).toHaveLength(initialPaidEvents + 1);

    const settled = (await attempts()).find(
      (row) => row.id === unboundPaid!.id,
    );
    expect(settled).toMatchObject({
      status: 'succeeded',
      providerPaymentId: paid.id,
      providerData: {
        destinationAccountId: destination,
        applicationFeeCents: expect.any(Number),
        actor: expect.objectContaining({ userId: expect.any(String) }),
      },
    });
    expect(settled?.providerData).not.toHaveProperty('payer');
    const confirmed = await receipt(unboundPaid!.id);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.payment.status).toBe('succeeded');
    expect(confirmed.body.charge.status).toBe('paid');
  });

  it('rejects a charge below the Stripe Pix minimum before reserving payment', async () => {
    const initialPosts = postedKeys.length;
    const rejected = await pay(smallChargeId);
    expect(rejected.status).toBe(422);
    expect(rejected.body.detail).toContain('R$ 0,50');
    expect(postedKeys).toHaveLength(initialPosts);
    const reserved = await withPlatform(app.platformDb.db, (tx) =>
      tx.select().from(payments).where(eq(payments.chargeId, smallChargeId)),
    );
    expect(reserved).toEqual([]);
  });
});
