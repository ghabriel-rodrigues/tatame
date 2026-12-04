import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { and, eq, sql } from 'drizzle-orm';
import {
  charges,
  eventRegistrations,
  events as eventsTable,
  orderItems,
  orders,
  payments,
  products,
  withTenant,
  type DbHandle,
  type DbTransaction,
} from '@tatame/db';
import {
  ErrorCodes,
  ProblemException,
  problem,
} from '../../../common/problem.js';
import { APP_DB } from '../../../infra/db/db.module.js';
import type { ProviderEvent } from '../../../infra/payments/payment-provider.port.js';
import {
  EVENTS_REGISTRATION_CANCELED,
  EVENTS_REGISTRATION_CONFIRMED,
  type RegistrationCanceledEvent,
  type RegistrationConfirmedEvent,
} from '../../events/events.events.js';
import {
  STORE_ORDER_CANCELED,
  STORE_ORDER_PAID,
  STORE_PRODUCT_LOW_STOCK,
  type OrderCanceledEvent,
  type OrderPaidEvent,
  type ProductLowStockEvent,
} from '../../store/store.events.js';
import {
  BILLING_CHARGE_PAID,
  BILLING_CHARGE_REFUNDED,
  type ChargePaidEvent,
  type ChargeRefundedEvent,
} from '../billing.events.js';
import {
  lockPaymentCharge,
  pendingStripePayments,
  readStripePixAttempt,
  stripePixBinding,
  type StripePixAttemptData,
} from './stripe-pix-attempt.js';

/** Who a settlement is attributed to in the audit trail. */
export interface BillingActor {
  userId: string;
  impersonatorUserId: string | null;
}

export interface ProviderEventOutcome {
  /** false = idempotent no-op (unknown or already-final payment). */
  applied: boolean;
  paymentId?: string;
  chargeId?: string;
}

type PaymentStateEvent = Extract<
  ProviderEvent,
  { type: 'payment.succeeded' | 'payment.failed' }
>;

type LockedPayment = {
  payment: typeof payments.$inferSelect;
  charge: typeof charges.$inferSelect;
  stripe?: StripePixAttemptData;
};

/**
 * THE normalized-event handler (backend wayfinder 05): every settlement —
 * simulate endpoint, inline card charge, mandate auto-settle at
 * materialization, admin refund, and the verified Stripe webhook — funnels
 * through here, so the entire paid-flow (charge status, receipt, audit,
 * domain events, repasse read model) is exercised identically regardless of
 * provider. Stripe can settle a matching reservation even before its
 * PaymentIntent ID has been recorded. Already-final payments no-op.
 *
 * Stripe events attribute settlement to the payer recorded at reservation and
 * carry the provider event ID in the audit entry.
 */
@Injectable()
export class ProviderEventsService {
  private readonly logger = new Logger('BillingProviderEvents');

  constructor(
    @Inject(APP_DB) private readonly appDb: DbHandle,
    private readonly events: EventEmitter2,
  ) {}

  async handleProviderEvent(
    event: ProviderEvent,
    actor: BillingActor,
  ): Promise<ProviderEventOutcome> {
    if (event.provider !== 'simulated') return { applied: false };
    switch (event.type) {
      case 'payment.succeeded':
        return this.onPaymentSucceeded(event, actor);
      case 'payment.failed':
        return this.onPaymentFailed(event);
      case 'payment.refunded':
        return this.onPaymentRefunded(event, actor);
      default:
        // subscription.* — platform SaaS side, owned by the platform slice.
        this.logger.log(
          `Ignoring provider event ${event.type} (not consumed in v1)`,
        );
        return { applied: false };
    }
  }

  async handleStripeWebhookEvent(
    event: ProviderEvent,
  ): Promise<ProviderEventOutcome> {
    if (event.provider !== 'stripe') return { applied: false };
    try {
      if (event.type === 'payment.succeeded' && event.stripe) {
        return await this.onPaymentSucceeded(event);
      }
      if (event.type === 'payment.failed' && event.stripe) {
        return await this.onPaymentFailed(event);
      }
      return { applied: false };
    } catch (error) {
      if (error instanceof ProblemException) throw error;
      throw problem(
        503,
        ErrorCodes.INTERNAL,
        'Pix settlement could not be recorded',
      );
    }
  }

  private async onPaymentSucceeded(
    event: Extract<ProviderEvent, { type: 'payment.succeeded' }>,
    actor?: BillingActor,
  ): Promise<ProviderEventOutcome> {
    let paid: ChargePaidEvent | null = null;
    let registrationConfirmed: RegistrationConfirmedEvent | null = null;
    let orderPaid: OrderPaidEvent | null = null;
    let lowStock: ProductLowStockEvent[] = [];
    const outcome = await withTenant(
      this.appDb.db,
      actor
        ? { tenantId: event.tenantId, userId: actor.userId }
        : event.tenantId,
      async (tx): Promise<ProviderEventOutcome> => {
        const target = await this.lockPaymentForEvent(tx, event);
        if (!target) return { applied: false };
        const { payment, charge, stripe } = target;
        const settlementActor = stripe?.actor ?? actor;
        if (!settlementActor) return { applied: false };
        // Idempotent re-delivery: a final payment never transitions again.
        if (
          payment.status !== 'pending' ||
          (charge.status !== 'open' && charge.status !== 'overdue')
        ) {
          return {
            applied: false,
            paymentId: payment.id,
            chargeId: payment.chargeId,
          };
        }
        if (
          event.provider === 'simulated' &&
          (await pendingStripePayments(tx, charge.id)).length
        ) {
          return { applied: false, paymentId: payment.id, chargeId: charge.id };
        }

        const paidAt = new Date(event.paidAt);
        const receiptUrl = `/v1/billing/payments/${payment.id}/receipt`;
        await tx
          .update(payments)
          .set({
            status: 'succeeded',
            paidAt,
            receiptUrl,
            ...(stripe && {
              providerPaymentId: event.providerPaymentId,
              providerData: stripePixBinding(stripe),
            }),
            updatedAt: new Date(),
          })
          .where(eq(payments.id, payment.id));

        await tx
          .update(charges)
          .set({ status: 'paid', updatedAt: new Date() })
          .where(eq(charges.id, charge.id));
        await this.audit(
          tx,
          event.tenantId,
          settlementActor,
          'billing.charge.paid',
          'charge',
          charge.id,
          {
            payment_id: payment.id,
            method: payment.method,
            provider: event.provider,
            provider_payment_id: event.providerPaymentId,
            ...(event.stripe && { provider_event_id: event.stripe.eventId }),
          },
        );
        paid = {
          tenantId: event.tenantId,
          chargeId: charge.id,
          origin: charge.origin,
          studentId: charge.studentId,
          guardianId: charge.guardianId,
          audience: charge.guardianId ? 'guardian' : 'student',
          amountCents: charge.amountCents,
          currency: charge.currency,
          dueDate: charge.dueDate,
          periodStart: charge.periodStart,
          paymentId: payment.id,
          method: payment.method,
          paidAt: paidAt.toISOString(),
          receiptUrl,
        };
        // Spec 008: settlement of an event-origin charge ALSO confirms its
        // registration — same handler, same transaction, so the simulate
        // button and the future Stripe webhook behave identically.
        registrationConfirmed = await this.confirmEventRegistration(
          tx,
          event.tenantId,
          settlementActor,
          charge,
        );
        // Spec 009: settlement of an order-origin charge ALSO flips the
        // order pending → paid and decrements stock — same handler, same
        // transaction, idempotent by the order-status transition itself.
        const settled = await this.settleOrder(
          tx,
          event.tenantId,
          settlementActor,
          charge,
          payment.id,
          paidAt,
        );
        if (settled) {
          orderPaid = settled.paid;
          lowStock = settled.lowStock;
        }
        return { applied: true, paymentId: payment.id, chargeId: charge.id };
      },
    );
    // Post-commit emission — only committed settlements reach listeners.
    if (paid) this.events.emit(BILLING_CHARGE_PAID, paid);
    if (registrationConfirmed) {
      this.events.emit(EVENTS_REGISTRATION_CONFIRMED, registrationConfirmed);
    }
    if (orderPaid) this.events.emit(STORE_ORDER_PAID, orderPaid);
    for (const event_ of lowStock)
      this.events.emit(STORE_PRODUCT_LOW_STOCK, event_);
    return outcome;
  }

  private async onPaymentFailed(
    event: Extract<ProviderEvent, { type: 'payment.failed' }>,
  ): Promise<ProviderEventOutcome> {
    return withTenant(this.appDb.db, event.tenantId, async (tx) => {
      const target = await this.lockPaymentForEvent(tx, event);
      if (!target || target.payment.status !== 'pending') {
        return {
          applied: false,
          paymentId: target?.payment.id,
          chargeId: target?.payment.chargeId,
        };
      }
      const { payment, stripe } = target;
      await tx
        .update(payments)
        .set({
          status: 'failed',
          ...(stripe && {
            providerPaymentId: event.providerPaymentId,
            providerData: stripePixBinding(stripe),
          }),
          updatedAt: new Date(),
        })
        .where(eq(payments.id, payment.id));
      // The charge stays open — the aluno simply tries again.
      return {
        applied: true,
        paymentId: payment.id,
        chargeId: payment.chargeId,
      };
    });
  }

  private async onPaymentRefunded(
    event: Extract<ProviderEvent, { type: 'payment.refunded' }>,
    actor: BillingActor,
  ): Promise<ProviderEventOutcome> {
    let refunded: ChargeRefundedEvent | null = null;
    let registrationCanceled: RegistrationCanceledEvent | null = null;
    let orderCanceled: OrderCanceledEvent | null = null;
    const outcome = await withTenant(
      this.appDb.db,
      { tenantId: event.tenantId, userId: actor.userId },
      async (tx): Promise<ProviderEventOutcome> => {
        const target = await this.lockExistingPayment(
          tx,
          event.provider,
          event.providerPaymentId,
        );
        if (!target) return { applied: false };
        const { payment, charge } = target;
        // Only settled payments refund; re-delivery no-ops.
        if (payment.status !== 'succeeded') {
          return {
            applied: false,
            paymentId: payment.id,
            chargeId: payment.chargeId,
          };
        }

        await tx
          .update(payments)
          .set({
            status: 'refunded',
            refundedAt: new Date(),
            providerRefundId: event.providerRefundId,
            refundReason: event.reason ?? null,
            updatedAt: new Date(),
          })
          .where(eq(payments.id, payment.id));

        if (charge.status === 'paid') {
          await tx
            .update(charges)
            .set({ status: 'refunded', updatedAt: new Date() })
            .where(eq(charges.id, charge.id));
          await this.audit(
            tx,
            event.tenantId,
            actor,
            'billing.charge.refunded',
            'charge',
            charge.id,
            {
              payment_id: payment.id,
              provider_refund_id: event.providerRefundId,
              reason: event.reason ?? null,
            },
          );
          refunded = {
            tenantId: event.tenantId,
            chargeId: charge.id,
            origin: charge.origin,
            studentId: charge.studentId,
            guardianId: charge.guardianId,
            audience: charge.guardianId ? 'guardian' : 'student',
            amountCents: charge.amountCents,
            currency: charge.currency,
            dueDate: charge.dueDate,
            periodStart: charge.periodStart,
            paymentId: payment.id,
            providerRefundId: event.providerRefundId,
          };
          // Spec 008: refunding an event-origin charge cancels its
          // registration — the audited admin refund is the only way a paid,
          // confirmed inscription is undone (recorded, never silently).
          registrationCanceled = await this.cancelEventRegistration(
            tx,
            event.tenantId,
            actor,
            charge,
          );
          // Spec 009: refunding an order-origin charge cancels its order and
          // restores the stock — cancellation and money never disagree, and
          // re-delivery no-ops on the already-canceled order.
          orderCanceled = await this.cancelOrderFromRefund(
            tx,
            event.tenantId,
            actor,
            charge,
          );
        }
        return { applied: true, paymentId: payment.id, chargeId: charge.id };
      },
    );
    if (refunded) this.events.emit(BILLING_CHARGE_REFUNDED, refunded);
    if (registrationCanceled) {
      this.events.emit(EVENTS_REGISTRATION_CANCELED, registrationCanceled);
    }
    if (orderCanceled) this.events.emit(STORE_ORDER_CANCELED, orderCanceled);
    return outcome;
  }

  /** `payment.succeeded` on an event charge: pending_payment → confirmed. */
  private async confirmEventRegistration(
    tx: DbTransaction,
    tenantId: string,
    actor: BillingActor,
    charge: typeof charges.$inferSelect,
  ): Promise<RegistrationConfirmedEvent | null> {
    if (charge.origin !== 'event' || !charge.eventRegistrationId) return null;
    const registration = await this.registrationOf(
      tx,
      charge.eventRegistrationId,
    );
    if (!registration || registration.status === 'confirmed') return null;

    await tx
      .update(eventRegistrations)
      .set({ status: 'confirmed', canceledAt: null, updatedAt: new Date() })
      .where(eq(eventRegistrations.id, registration.id));
    await this.audit(
      tx,
      tenantId,
      actor,
      'events.registration.confirmed',
      'event_registration',
      registration.id,
      {
        event_id: registration.eventId,
        student_id: registration.studentId,
        charge_id: charge.id,
      },
    );
    return {
      tenantId,
      eventId: registration.eventId,
      eventName: registration.eventName,
      registrationId: registration.id,
      studentId: registration.studentId,
      guardianId: charge.guardianId,
      audience: charge.guardianId ? 'guardian' : 'student',
      priceCents: registration.priceCents,
    };
  }

  /** `payment.refunded` on an event charge: confirmed → canceled. */
  private async cancelEventRegistration(
    tx: DbTransaction,
    tenantId: string,
    actor: BillingActor,
    charge: typeof charges.$inferSelect,
  ): Promise<RegistrationCanceledEvent | null> {
    if (charge.origin !== 'event' || !charge.eventRegistrationId) return null;
    const registration = await this.registrationOf(
      tx,
      charge.eventRegistrationId,
    );
    if (!registration || registration.status === 'canceled') return null;

    await tx
      .update(eventRegistrations)
      .set({
        status: 'canceled',
        canceledAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(eventRegistrations.id, registration.id));
    await this.audit(
      tx,
      tenantId,
      actor,
      'events.registration.canceled',
      'event_registration',
      registration.id,
      {
        event_id: registration.eventId,
        student_id: registration.studentId,
        charge_id: charge.id,
        via: 'refund',
      },
    );
    return {
      tenantId,
      eventId: registration.eventId,
      eventName: registration.eventName,
      registrationId: registration.id,
      studentId: registration.studentId,
      guardianId: charge.guardianId,
      audience: charge.guardianId ? 'guardian' : 'student',
      priceCents: registration.priceCents,
      via: 'refund',
    };
  }

  /**
   * `payment.succeeded` on an order charge (spec 009): pending → paid + stock
   * decrement, exactly once. Idempotency rides the order-status transition —
   * a `paid` order is never re-decremented under event re-delivery. The
   * decrement is an atomic SQL update (no read-then-write) so two settlements
   * on the same product never lose an update; there is deliberately NO floor:
   * the oversell race drives stock negative rather than failing a paid
   * payment (story 34), surfaced on the admin board. A decrement that crosses
   * the product's threshold collects the low-stock event (story: emitted
   * exactly on the crossing, not on every low read).
   */
  private async settleOrder(
    tx: DbTransaction,
    tenantId: string,
    actor: BillingActor,
    charge: typeof charges.$inferSelect,
    paymentId: string,
    paidAt: Date,
  ): Promise<{
    paid: OrderPaidEvent;
    lowStock: ProductLowStockEvent[];
  } | null> {
    if (charge.origin !== 'order' || !charge.orderId) return null;
    const [order] = await tx
      .select()
      .from(orders)
      .where(eq(orders.id, charge.orderId));
    if (!order || order.status !== 'pending') return null;

    await tx
      .update(orders)
      .set({ status: 'paid', updatedAt: new Date() })
      .where(eq(orders.id, order.id));

    const items = await tx
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id));
    const lowStock: ProductLowStockEvent[] = [];
    let productName = '';
    for (const item of items) {
      const [updated] = await tx
        .update(products)
        .set({
          stockQty: sql`${products.stockQty} - ${item.quantity}`,
          updatedAt: new Date(),
        })
        .where(eq(products.id, item.productId))
        .returning();
      if (!updated) continue;
      productName = productName || updated.name;
      const before = updated.stockQty + item.quantity;
      if (
        updated.status === 'active' &&
        before > updated.lowStockThreshold &&
        updated.stockQty <= updated.lowStockThreshold
      ) {
        lowStock.push({
          tenantId,
          productId: updated.id,
          name: updated.name,
          stockQty: updated.stockQty,
          lowStockThreshold: updated.lowStockThreshold,
        });
      }
    }

    await this.audit(
      tx,
      tenantId,
      actor,
      'store.order.status_changed',
      'order',
      order.id,
      {
        from: 'pending',
        to: 'paid',
        via: 'payment',
        charge_id: charge.id,
        payment_id: paymentId,
      },
    );
    return {
      paid: {
        tenantId,
        orderId: order.id,
        number: order.number,
        buyerUserId: order.buyerUserId,
        totalCents: order.totalCents,
        chargeId: charge.id,
        paymentId,
        productName,
        paidAt: paidAt.toISOString(),
      },
      lowStock,
    };
  }

  /**
   * `payment.refunded` on an order charge (spec 009): the paid (or further
   * along) order flips to canceled and the stock is restored, exactly once —
   * a `canceled` order no-ops under re-delivery. Pending orders never reach
   * here (their charge was never paid).
   */
  private async cancelOrderFromRefund(
    tx: DbTransaction,
    tenantId: string,
    actor: BillingActor,
    charge: typeof charges.$inferSelect,
  ): Promise<OrderCanceledEvent | null> {
    if (charge.origin !== 'order' || !charge.orderId) return null;
    const [order] = await tx
      .select()
      .from(orders)
      .where(eq(orders.id, charge.orderId));
    if (!order || order.status === 'canceled' || order.status === 'pending')
      return null;

    await tx
      .update(orders)
      .set({
        status: 'canceled',
        canceledAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(orders.id, order.id));

    const items = await tx
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id));
    for (const item of items) {
      await tx
        .update(products)
        .set({
          stockQty: sql`${products.stockQty} + ${item.quantity}`,
          updatedAt: new Date(),
        })
        .where(eq(products.id, item.productId));
    }

    await this.audit(
      tx,
      tenantId,
      actor,
      'store.order.canceled',
      'order',
      order.id,
      {
        from: order.status,
        via: 'refund',
        charge_id: charge.id,
        stock_restored: true,
      },
    );
    return {
      tenantId,
      orderId: order.id,
      number: order.number,
      buyerUserId: order.buyerUserId,
      totalCents: order.totalCents,
      refunded: true,
    };
  }

  private async registrationOf(tx: DbTransaction, registrationId: string) {
    const [row] = await tx
      .select({
        id: eventRegistrations.id,
        eventId: eventRegistrations.eventId,
        studentId: eventRegistrations.studentId,
        status: eventRegistrations.status,
        eventName: eventsTable.name,
        priceCents: eventsTable.priceCents,
      })
      .from(eventRegistrations)
      .innerJoin(
        eventsTable,
        and(
          eq(eventsTable.tenantId, eventRegistrations.tenantId),
          eq(eventsTable.id, eventRegistrations.eventId),
        ),
      )
      .where(eq(eventRegistrations.id, registrationId));
    return row ?? null;
  }

  private async paymentByProviderId(
    tx: DbTransaction,
    provider: 'simulated' | 'stripe',
    providerPaymentId: string,
  ) {
    const [row] = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.provider, provider),
          eq(payments.providerPaymentId, providerPaymentId),
        ),
      );
    return row ?? null;
  }

  private async lockExistingPayment(
    tx: DbTransaction,
    provider: 'simulated' | 'stripe',
    providerPaymentId: string,
  ): Promise<LockedPayment | null> {
    const found = await this.paymentByProviderId(
      tx,
      provider,
      providerPaymentId,
    );
    if (!found) return null;
    const charge = await lockPaymentCharge(tx, found.chargeId);
    if (!charge) return null;
    const payment = await this.paymentByProviderId(
      tx,
      provider,
      providerPaymentId,
    );
    return payment ? { charge, payment } : null;
  }

  private async lockPaymentForEvent(
    tx: DbTransaction,
    event: PaymentStateEvent,
  ): Promise<LockedPayment | null> {
    if (event.provider === 'simulated') {
      return this.lockExistingPayment(
        tx,
        event.provider,
        event.providerPaymentId,
      );
    }
    const binding = event.stripe;
    if (!binding) return null;

    // Reservation, binding and settlement serialize on the same charge row.
    const charge = await lockPaymentCharge(tx, binding.chargeId);
    if (charge?.origin !== 'plan' || charge.tenantId !== event.tenantId)
      return null;
    const [payment] = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.id, binding.paymentId),
          eq(payments.chargeId, charge.id),
          eq(payments.provider, 'stripe'),
          eq(payments.method, 'pix'),
        ),
      );
    if (!payment || payment.tenantId !== event.tenantId) return null;

    const snapshot = readStripePixAttempt(payment.providerData);
    if (
      !snapshot ||
      snapshot.destinationAccountId !== binding.destinationAccountId ||
      payment.amountCents !== binding.amountCents ||
      payment.currency !== binding.currency.toUpperCase() ||
      payment.amountCents !== charge.amountCents ||
      payment.currency !== charge.currency
    )
      return null;

    if (
      payment.providerPaymentId !== event.providerPaymentId &&
      (payment.providerPaymentId !== null || payment.status !== 'pending')
    )
      return null;

    return { charge, payment, stripe: snapshot };
  }

  /** In-transaction audit via the append-only SECURITY DEFINER seam. */
  private async audit(
    tx: DbTransaction,
    tenantId: string,
    actor: BillingActor,
    action: string,
    targetType: string,
    targetId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await tx.execute(sql`
      SELECT audit_append(
        ${tenantId}::uuid,
        ${actor.userId}::uuid,
        ${actor.impersonatorUserId}::uuid,
        ${action},
        ${targetType},
        ${targetId}::text,
        ${JSON.stringify(metadata)}::jsonb
      )
    `);
  }
}
