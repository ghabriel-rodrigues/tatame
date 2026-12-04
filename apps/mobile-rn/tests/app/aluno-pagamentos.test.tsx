/**
 * Payment sheets (BIL.17, aluno-13/14/15): Pix — QR from the provider
 * payload, copia-e-cola copy to clipboard, "Simular pagamento" gated on the
 * simulated provider (story 44) settling the charge through the simulate
 * endpoint; boleto — linha digitável + barcode + "Simular compensação";
 * cartão — display-metadata-only body (the number never leaves the device),
 * recurrence toggle creating the mandate in the same gesture, inline
 * settlement with the success pop.
 */

import {
  act,
  fireEvent,
  renderRouter,
  screen,
  waitFor,
} from 'expo-router/testing-library';
import { AccessibilityInfo } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as SecureStore from 'expo-secure-store';
import QRCode from 'react-native-qrcode-svg';
import { tokens } from '@tatame/design-system/native';
import type { PaymentView } from '../../src/features/billing/types';
import { queryClient } from '../../src/session/api';
import { sessionTestApi } from '../../src/session/session-store';
import {
  installFetchMock,
  json,
  makeMe,
  type FetchHandler,
} from '../helpers/session';
import { makeAlunoHome } from '../helpers/attendance';
import {
  CHARGE_ID,
  LINHA_DIGITAVEL,
  PIX_PAYMENT_ID,
  makeBoletoPayment,
  makeOpenCharge,
  makePixPayment,
  makeReceipt,
  makeWallet,
} from '../helpers/billing';

jest.useFakeTimers();

const STRIPE_PIX_CODE = '00020101021226830014br.gov.bcb.pixTEST-PIX-CODE';
const RECEIPT_PATH = `/v1/billing/payments/${PIX_PAYMENT_ID}/receipt`;

function pendingReceipt() {
  return json(404, { status: 404, code: 'resource.not_found' });
}

const secure = SecureStore as unknown as { __reset: () => void };
const clipboard = Clipboard as unknown as {
  __reset: () => void;
  __copied: () => string[];
};

interface PaymentLog {
  paymentBodies: unknown[];
  simulated: string[];
}

function renderWallet(
  options: {
    provider?: 'simulated' | 'stripe';
    method?: 'pix' | 'boleto';
    pixExpiresAt?: string;
  } = {},
  override?: FetchHandler,
): PaymentLog {
  const log: PaymentLog = { paymentBodies: [], simulated: [] };
  let paid = false;
  installFetchMock((request) => {
    const overridden = override?.(request);
    if (overridden) return overridden;
    if (request.method === 'GET' && request.path === '/v1/aluno/home') {
      return json(200, makeAlunoHome());
    }
    if (request.method === 'GET' && request.path === '/v1/aluno/wallet') {
      return json(200, makeWallet({ paid }));
    }
    if (
      request.method === 'POST' &&
      request.path === `/v1/aluno/wallet/charges/${CHARGE_ID}/payments`
    ) {
      log.paymentBodies.push(request.body);
      const body = request.body as { method: string; recurrence?: boolean };
      if (body.method === 'card') {
        paid = true;
        return json(201, {
          payment: makePixPayment({
            method: 'card',
            status: 'succeeded',
            paidAt: '2026-08-09T10:00:00.000Z',
            providerData: null,
          }),
          charge: makeOpenCharge({ status: 'paid' }),
          mandateCreated: body.recurrence === true,
        });
      }
      const payment =
        body.method === 'boleto'
          ? makeBoletoPayment({ provider: options.provider ?? 'simulated' })
          : options.provider === 'stripe'
            ? makePixPayment({
                provider: 'stripe',
                providerData: {
                  qrPayload: STRIPE_PIX_CODE,
                  copiaECola: STRIPE_PIX_CODE,
                  expiresAt:
                    options.pixExpiresAt ??
                    new Date(Date.now() + 60_000).toISOString(),
                } as unknown as PaymentView['providerData'],
              })
            : makePixPayment();
      return json(201, {
        payment,
        charge: makeOpenCharge(),
        mandateCreated: false,
      });
    }
    if (request.method === 'GET' && request.path === RECEIPT_PATH) {
      return pendingReceipt();
    }
    const simulateMatch =
      /^\/v1\/billing\/payments\/([0-9a-f-]+)\/simulate$/.exec(request.path);
    if (request.method === 'POST' && simulateMatch) {
      log.simulated.push(simulateMatch[1] ?? '');
      paid = true;
      return json(200, {
        payment: makePixPayment({
          status: 'succeeded',
          paidAt: '2026-08-09T10:00:00.000Z',
        }),
        charge: makeOpenCharge({ status: 'paid' }),
      });
    }
    return null;
  });
  sessionTestApi.seed({
    status: 'authed',
    session: makeMe({ role: 'student' }),
  });
  renderRouter('src/app');
  act(() => {
    jest.advanceTimersByTime(2000);
  });
  return log;
}

async function openCarteiraTab(): Promise<void> {
  await waitFor(() => expect(screen.getByLabelText('Carteira')).toBeTruthy());
  await act(async () => {
    fireEvent.press(screen.getByLabelText('Carteira'));
  });
  await waitFor(() =>
    expect(screen.getByTestId('mensalidade-card')).toBeTruthy(),
  );
}

async function openSheet(
  buttonText: string,
  sheetTestId: string,
): Promise<void> {
  await act(async () => {
    fireEvent.press(screen.getByText(buttonText));
  });
  await waitFor(() => expect(screen.getByTestId(sheetTestId)).toBeTruthy());
}

describe('aluno payment sheets (BIL.17)', () => {
  beforeEach(() => {
    secure.__reset();
    clipboard.__reset();
    sessionTestApi.reset();
    queryClient.clear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('Pix sheet creates the attempt, renders the QR and copies the copia-e-cola', async () => {
    const log = renderWallet();
    await openCarteiraTab();
    await openSheet('Pagar com Pix', 'pix-sheet');

    await waitFor(() => expect(screen.getByTestId('pix-qr')).toBeTruthy());
    expect(log.paymentBodies).toContainEqual({ method: 'pix' });
    // Card button + sheet title both render the copy.
    expect(screen.getAllByText('Pagar com Pix').length).toBeGreaterThan(1);
    expect(
      screen.getByText('Mensalidade de agosto · Alpha Jiu-Jitsu'),
    ).toBeTruthy();
    expect(screen.getAllByText('R$ 180,00').length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.press(screen.getByText('Copiar código Pix'));
    });
    expect(clipboard.__copied()).toContainEqual(`TATAME-SIM-PIX-${CHARGE_ID}`);
    await waitFor(() =>
      expect(screen.getByText('Código Pix copiado.')).toBeTruthy(),
    );
  });

  it('Simular pagamento settles the charge and flips the card to Paga (story 10/15)', async () => {
    const log = renderWallet();
    await openCarteiraTab();
    await openSheet('Pagar com Pix', 'pix-sheet');

    await waitFor(() =>
      expect(screen.getByText('Simular pagamento')).toBeTruthy(),
    );
    await act(async () => {
      fireEvent.press(screen.getByText('Simular pagamento'));
    });

    await waitFor(() =>
      expect(screen.getByTestId('payment-success-pop')).toBeTruthy(),
    );
    expect(log.simulated).toEqual([PIX_PAYMENT_ID]);
    expect(screen.getByText('Pagamento confirmado')).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByText('Fechar'));
    });
    // Settlement lands via refetch, never optimistically.
    await waitFor(() => expect(screen.getByText('Paga')).toBeTruthy());
  });

  it('copies the Stripe code and confirms the opened charge after a temporary receipt failure', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    let receiptStatus = 404;
    const receiptResponses: number[] = [];
    const log = renderWallet({ provider: 'stripe' }, (request) => {
      if (request.method !== 'GET') return null;
      if (request.path === RECEIPT_PATH) {
        receiptResponses.push(receiptStatus);
        if (receiptStatus === 404) return pendingReceipt();
        if (receiptStatus === 503) {
          return json(503, { status: 503, code: 'service.unavailable' });
        }
        return json(
          200,
          makeReceipt({
            payment: makePixPayment({
              provider: 'stripe',
              status: 'succeeded',
            }),
            charge: makeOpenCharge({ status: 'paid' }),
          }),
        );
      }
      if (receiptStatus === 200 && request.path === '/v1/aluno/wallet') {
        return json(200, {
          ...makeWallet(),
          currentCharge: makeOpenCharge({
            id: '018f0000-0000-7000-b002-000000000004',
            dueDate: '2026-09-10',
            periodStart: '2026-09-01',
            periodEnd: '2026-09-30',
          }),
        });
      }
      return null;
    });
    await openCarteiraTab();
    await openSheet('Pagar com Pix', 'pix-sheet');

    await waitFor(() => expect(screen.getByTestId('pix-qr')).toBeTruthy());
    await waitFor(() => expect(receiptResponses).toContain(404));
    expect(screen.UNSAFE_getByType(QRCode).props).toMatchObject({
      value: STRIPE_PIX_CODE,
      size: 150,
      quietZone: 29,
      ecl: 'M',
      color: tokens.color.gray['950'],
      backgroundColor: tokens.color.white,
    });
    expect(screen.queryByText('Simular pagamento')).toBeNull();
    expect(screen.queryByTestId('payment-success-pop')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByText('Copiar código Pix'));
    });
    expect(clipboard.__copied()).toEqual([STRIPE_PIX_CODE]);
    expect(screen.getByText('Código Pix copiado.')).toBeTruthy();

    receiptStatus = 503;
    await act(async () => {
      jest.advanceTimersByTime(4_000);
    });
    await waitFor(() => expect(receiptResponses).toContain(503));
    expect(screen.queryByTestId('payment-success-pop')).toBeNull();
    expect(announce).not.toHaveBeenCalled();

    receiptStatus = 200;
    await act(async () => {
      jest.advanceTimersByTime(4_000);
    });
    await waitFor(() =>
      expect(screen.getByTestId('payment-success-pop')).toBeTruthy(),
    );
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith('Pagamento confirmado');
    expect(log.simulated).toEqual([]);
    await waitFor(() =>
      expect(
        screen.getByText('Mensalidade · setembro', {
          includeHiddenElements: true,
        }),
      ).toBeTruthy(),
    );
    expect(
      screen.getByText('Mensalidade de agosto · Alpha Jiu-Jitsu'),
    ).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByText('Fechar'));
    });
    expect(screen.queryByTestId('pix-sheet')).toBeNull();
  });

  it('hides the Stripe code at its provider expiry and stops checking on close', async () => {
    let receiptRequests = 0;
    renderWallet(
      {
        provider: 'stripe',
        pixExpiresAt: new Date(Date.now() + 20_000).toISOString(),
      },
      (request) => {
        if (request.method !== 'GET' || request.path !== RECEIPT_PATH)
          return null;
        receiptRequests += 1;
        return pendingReceipt();
      },
    );
    await openCarteiraTab();
    await openSheet('Pagar com Pix', 'pix-sheet');

    await waitFor(() => expect(screen.getByTestId('pix-qr')).toBeTruthy());
    await act(async () => {
      jest.advanceTimersByTime(20_000);
    });
    expect(screen.queryByTestId('pix-qr')).toBeNull();
    expect(screen.queryByText('Copiar código Pix')).toBeNull();
    expect(screen.getByText(/Código Pix expirado/)).toBeTruthy();
    expect(clipboard.__copied()).toEqual([]);

    await act(async () => {
      fireEvent.press(screen.getByTestId('pix-sheet-scrim'));
    });
    const requestsAtClose = receiptRequests;
    expect(requestsAtClose).toBeGreaterThan(0);
    await act(async () => {
      jest.advanceTimersByTime(8_000);
    });
    expect(receiptRequests).toBe(requestsAtClose);
  });

  it('shows a copy failure when the clipboard rejects the Pix code', async () => {
    jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false);
    renderWallet({ provider: 'stripe' });
    await openCarteiraTab();
    await openSheet('Pagar com Pix', 'pix-sheet');

    await waitFor(() => expect(screen.getByTestId('pix-qr')).toBeTruthy());
    await act(async () => {
      fireEvent.press(screen.getByText('Copiar código Pix'));
    });
    expect(
      screen.getByText('Não foi possível copiar o código Pix.'),
    ).toBeTruthy();
    expect(screen.queryByText('Código Pix copiado.')).toBeNull();
  });

  it('boleto sheet renders barcode + linha digitável with copy and compensação (story 11)', async () => {
    const log = renderWallet();
    await openCarteiraTab();
    await openSheet('Boleto', 'boleto-sheet');

    await waitFor(() =>
      expect(screen.getByTestId('boleto-barcode')).toBeTruthy(),
    );
    expect(log.paymentBodies).toContainEqual({ method: 'boleto' });
    expect(screen.getByText('Boleto bancário')).toBeTruthy();
    expect(screen.getByText(LINHA_DIGITAVEL)).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByText('Copiar linha digitável'));
    });
    expect(clipboard.__copied()).toContainEqual(LINHA_DIGITAVEL);
    await waitFor(() =>
      expect(screen.getByText('Linha digitável copiada.')).toBeTruthy(),
    );

    await act(async () => {
      fireEvent.press(screen.getByText('Simular compensação'));
    });
    await waitFor(() =>
      expect(screen.getByTestId('payment-success-pop')).toBeTruthy(),
    );
    expect(screen.getByText('O boleto foi compensado.')).toBeTruthy();
  });

  it('cartão posts display metadata only and settles inline (story 12)', async () => {
    const log = renderWallet();
    await openCarteiraTab();
    await openSheet('Cartão', 'card-sheet');

    fireEvent.changeText(
      screen.getByLabelText('Número do cartão'),
      '4242424242424242',
    );
    fireEvent.changeText(
      screen.getByLabelText('Nome impresso no cartão'),
      'LUCAS ALMEIDA',
    );
    fireEvent.changeText(screen.getByLabelText('Validade (MM/AA)'), '1228');
    fireEvent.changeText(screen.getByLabelText('CVV'), '123');

    await act(async () => {
      fireEvent.press(screen.getByText('Pagar R$ 180,00'));
    });

    await waitFor(() =>
      expect(screen.getByTestId('payment-success-pop')).toBeTruthy(),
    );
    expect(log.paymentBodies).toEqual([
      {
        method: 'card',
        recurrence: false,
        card: { holderName: 'LUCAS ALMEIDA', last4: '4242' },
      },
    ]);
    // The full number NEVER rides the request (backend display-metadata rule).
    expect(JSON.stringify(log.paymentBodies)).not.toContain('4242424242424242');
  });

  it('recurrence toggle creates the mandate in the same gesture (story 12/13)', async () => {
    const log = renderWallet();
    await openCarteiraTab();
    await openSheet('Cartão', 'card-sheet');

    fireEvent.changeText(
      screen.getByLabelText('Número do cartão'),
      '4242424242424242',
    );
    fireEvent.changeText(
      screen.getByLabelText('Nome impresso no cartão'),
      'LUCAS ALMEIDA',
    );
    fireEvent.changeText(screen.getByLabelText('Validade (MM/AA)'), '1228');
    fireEvent.changeText(screen.getByLabelText('CVV'), '123');
    fireEvent(screen.getByTestId('recurrence-toggle'), 'valueChange', true);

    await act(async () => {
      fireEvent.press(screen.getByText('Pagar R$ 180,00'));
    });

    await waitFor(() =>
      expect(screen.getByTestId('payment-success-pop')).toBeTruthy(),
    );
    expect(log.paymentBodies).toContainEqual({
      method: 'card',
      recurrence: true,
      card: { holderName: 'LUCAS ALMEIDA', last4: '4242' },
    });
    expect(screen.getByText(/Recorrência mensal ativada/)).toBeTruthy();
  });
});
