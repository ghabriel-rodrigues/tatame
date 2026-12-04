import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import QRCode from 'react-native-qrcode-svg';
import { parseProblem } from '@tatame/shared';
import {
  BottomSheet,
  TatameButton,
  Text,
  tokens,
  useTheme,
} from '@tatame/design-system/native';
import { api } from '../../api/query';
import { formatBRL, isSimulated, providerField } from './format';
import { CopiedNotice, PaymentSuccess } from './ui';
import {
  usePendingPayment,
  useSimulatePayment,
  useSettleInvalidation,
  type PaymentScope,
} from './use-payment';

const RECEIPT_POLL_MS = 4_000;
const QR_BACKGROUND = tokens.color.white;
const QR_FOREGROUND = tokens.color.gray['950'];
const QR_SIZE = 150;
const QR_MIN_MODULES_PER_SIDE = 21;
const QR_QUIET_ZONE = Math.ceil((QR_SIZE * 4) / QR_MIN_MODULES_PER_SIDE);

function shouldKeepPollingReceipt(error: unknown): boolean {
  const status = parseProblem(error)?.status;
  return (
    !status ||
    status === 404 ||
    status === 408 ||
    status === 429 ||
    status >= 500
  );
}

export interface PixSheetProps {
  open: boolean;
  onClose: () => void;
  scope: PaymentScope;
  chargeId: string;
  amountCents: number;
  /** "Mensalidade de agosto · Horizonte BJJ" / "· Pedro Silveira" (story 18). */
  subtitle: string;
  /** Success-pop caption; defaults to the mensalidade copy (spec 008 events override it). */
  successCaption?: string;
  /** Extra invalidations after settlement (e.g. event registration queries, spec 008). */
  onSettled?: () => void;
}

export function PixSheet({
  open,
  onClose,
  scope,
  chargeId,
  amountCents,
  subtitle,
  successCaption,
  onSettled,
}: PixSheetProps) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [elapsedDeadline, setElapsedDeadline] = useState<number | null>(null);
  const notifiedPayment = useRef<string | null>(null);

  const { payment, receivedAt, pending, error } = usePendingPayment({
    scope,
    chargeId,
    method: 'pix',
  });
  const invalidate = useSettleInvalidation(scope);
  const simulate = useSimulatePayment(() => {
    invalidate();
    onSettled?.();
  });

  const qrPayload = payment ? providerField(payment, 'qrPayload') : null;
  const copiaECola = payment ? providerField(payment, 'copiaECola') : null;
  const isStripe = payment?.provider === 'stripe';
  const simulated = payment !== null && isSimulated(payment);
  const expiresAt = isStripe
    ? Date.parse(providerField(payment, 'expiresAt') ?? '')
    : NaN;
  const deadline = Number.isFinite(expiresAt) ? expiresAt : null;
  const pendingStripe = isStripe && payment.status === 'pending';
  const expired =
    pendingStripe &&
    deadline !== null &&
    ((receivedAt !== null && receivedAt >= deadline) ||
      elapsedDeadline === deadline);

  useEffect(() => {
    if (!open || deadline === null || expired) return;
    const timer = setTimeout(
      () => setElapsedDeadline(deadline),
      Math.max(0, deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [open, deadline, expired]);

  const receipt = api.useQuery(
    'get',
    '/v1/billing/payments/{id}/receipt',
    { params: { path: { id: payment?.id ?? '' } } },
    {
      enabled: open && pendingStripe && scope !== 'store',
      retry: false,
      refetchInterval: ({ state }) =>
        state.data || !shouldKeepPollingReceipt(state.error)
          ? false
          : RECEIPT_POLL_MS,
    },
  );
  const receiptPayment = receipt.data?.payment;
  const receiptStatus =
    receiptPayment?.id === payment?.id && receiptPayment?.provider === 'stripe'
      ? receiptPayment.status
      : null;
  const confirmed =
    isStripe &&
    (payment.status === 'succeeded' || receiptStatus === 'succeeded');
  const confirmedId = confirmed ? payment.id : null;

  useEffect(() => {
    if (!open || !confirmedId || notifiedPayment.current === confirmedId)
      return;
    notifiedPayment.current = confirmedId;
    AccessibilityInfo.announceForAccessibility('Pagamento confirmado');
    invalidate();
    onSettled?.();
  }, [open, confirmedId, invalidate, onSettled]);

  const refunded =
    isStripe && (payment.status === 'refunded' || receiptStatus === 'refunded');
  const missingCode =
    !qrPayload || !copiaECola || (isStripe && qrPayload !== copiaECola);
  const unavailable =
    payment !== null &&
    !refunded &&
    (payment.status !== 'pending' ||
      (!simulated && !isStripe) ||
      missingCode ||
      (isStripe && deadline === null));
  const allowCode =
    payment?.status === 'pending' &&
    !refunded &&
    !missingCode &&
    (simulated || (pendingStripe && deadline !== null && !expired));
  const receiptError =
    pendingStripe &&
    receipt.isError &&
    !shouldKeepPollingReceipt(receipt.error);

  const copy = async () => {
    if (
      !allowCode ||
      !copiaECola ||
      (deadline !== null && Date.now() >= deadline)
    ) {
      return;
    }
    setCopied(false);
    setCopyError(false);
    try {
      if (await Clipboard.setStringAsync(copiaECola)) {
        setCopied(true);
      } else {
        setCopyError(true);
      }
    } catch {
      setCopyError(true);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Pagar com Pix"
      subtitle={subtitle}
      testID="pix-sheet"
    >
      {simulate.settled || confirmed ? (
        <PaymentSuccess
          caption={successCaption ?? 'A mensalidade foi paga via Pix.'}
          onClose={onClose}
        />
      ) : (
        <View style={{ gap: theme.space['4'], alignItems: 'stretch' }}>
          {pending ? (
            <Text variant="caption">Gerando cobrança Pix…</Text>
          ) : null}
          {error ? (
            <Text variant="caption" color={theme.color.danger['500']}>
              {error}
            </Text>
          ) : null}
          {expired ? (
            <Text variant="caption" accessibilityLiveRegion="polite">
              Código Pix expirado. Feche esta tela e abra a cobrança para tentar
              de novo.
            </Text>
          ) : null}
          {refunded ? (
            <Text variant="caption">Este pagamento foi reembolsado.</Text>
          ) : null}
          {unavailable ? (
            <Text variant="caption" color={theme.color.danger['500']}>
              Código Pix indisponível. Feche esta tela e tente novamente.
            </Text>
          ) : null}
          {receiptError ? (
            <Text variant="caption" color={theme.color.danger['500']}>
              Não foi possível consultar a confirmação. Se você já pagou,
              confira o histórico.
            </Text>
          ) : null}
          {allowCode && qrPayload ? (
            <>
              <View style={{ alignItems: 'center', gap: theme.space['3'] }}>
                <View
                  testID="pix-qr"
                  accessible
                  accessibilityRole="image"
                  accessibilityLabel="QR Code Pix"
                  style={{
                    padding: theme.space['3'],
                    borderRadius: theme.radius.lg,
                    borderWidth: 1,
                    borderColor: theme.color.border['1'],
                    backgroundColor: QR_BACKGROUND,
                  }}
                >
                  <QRCode
                    value={qrPayload}
                    size={QR_SIZE}
                    quietZone={QR_QUIET_ZONE}
                    ecl="M"
                    color={QR_FOREGROUND}
                    backgroundColor={QR_BACKGROUND}
                  />
                </View>
                <Text variant="title" weight="bold">
                  {formatBRL(amountCents)}
                </Text>
              </View>
              <TatameButton
                fullWidth
                variant="secondary"
                label="Copiar código Pix"
                onPress={() => void copy()}
              />
              {copied ? (
                <CopiedNotice
                  message="Código Pix copiado."
                  onHide={() => setCopied(false)}
                />
              ) : null}
              {copyError ? (
                <Text variant="caption" color={theme.color.danger['500']}>
                  Não foi possível copiar o código Pix.
                </Text>
              ) : null}
              {simulate.error ? (
                <Text variant="caption" color={theme.color.danger['500']}>
                  {simulate.error}
                </Text>
              ) : null}
              {simulated ? (
                <TatameButton
                  fullWidth
                  label="Simular pagamento"
                  loading={simulate.pending}
                  onPress={() => simulate.run(payment.id)}
                />
              ) : null}
              {pendingStripe && !receiptError ? (
                <Text variant="caption">
                  Aguardando confirmação do pagamento.
                </Text>
              ) : null}
            </>
          ) : null}
        </View>
      )}
    </BottomSheet>
  );
}
