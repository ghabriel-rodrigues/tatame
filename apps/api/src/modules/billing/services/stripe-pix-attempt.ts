import { and, eq } from 'drizzle-orm';
import { charges, payments, type DbTransaction } from '@tatame/db';
import { z } from 'zod';

const pixData = z.object({
  qrPayload: z.string().min(1),
  copiaECola: z.string().min(1),
  expiresAt: z.iso.datetime(),
});

const attemptData = z.object({
  destinationAccountId: z.string().min(1),
  applicationFeeCents: z.number().int().nonnegative(),
  actor: z.object({
    userId: z.uuid(),
    impersonatorUserId: z.uuid().nullable(),
  }),
  payer: z.object({ name: z.string().min(1), email: z.email() }).optional(),
  pix: pixData.optional(),
});

export type StripePixAttemptData = z.infer<typeof attemptData>;

export function readStripePixAttempt(
  value: unknown,
): StripePixAttemptData | null {
  const parsed = attemptData.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function stripePixBinding({
  destinationAccountId,
  applicationFeeCents,
  actor,
}: StripePixAttemptData) {
  return { destinationAccountId, applicationFeeCents, actor };
}

export async function lockPaymentCharge(tx: DbTransaction, chargeId: string) {
  const [charge] = await tx
    .select()
    .from(charges)
    .where(eq(charges.id, chargeId))
    .for('update');
  return charge ?? null;
}

export async function pendingStripePayments(
  tx: DbTransaction,
  chargeId: string,
) {
  return tx
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.chargeId, chargeId),
        eq(payments.provider, 'stripe'),
        eq(payments.status, 'pending'),
      ),
    )
    .limit(2);
}
