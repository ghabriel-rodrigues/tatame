import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_CONFIG } from '../config/app-config.js';
import { NotificationsModule } from './notifications.module.js';
import {
  NOTIFICATION_PORT,
  type NotificationPort,
} from './notification.port.js';

const reset = {
  to: 'athlete@example.com',
  fullName: 'Aluno <example>',
  resetUrl: 'https://example.com/reset?token=local-test-value',
  deepLink: 'tatame://reset?token=local-test-value',
};

async function sendReset(resendApiKey: string | null) {
  const app = await Test.createTestingModule({ imports: [NotificationsModule] })
    .useMocker((token) =>
      token === APP_CONFIG
        ? {
            isProduction: true,
            resendApiKey,
            resendFromEmail: 'no-reply@example.com',
          }
        : undefined,
    )
    .compile();
  try {
    await app.get<NotificationPort>(NOTIFICATION_PORT).sendPasswordReset(reset);
  } finally {
    await app.close();
  }
}

describe('production recovery delivery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('records a warning without revealing the recipient or reset links when mail is unconfigured', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});

    await sendReset(null);

    const messages = JSON.stringify(log.mock.calls);
    expect(messages).not.toContain(reset.to);
    expect(messages).not.toContain(reset.resetUrl);
    expect(messages).not.toContain(reset.deepLink);
    expect(warn).toHaveBeenCalledWith(
      'Password reset email delivery is not configured',
    );
  });

  it('does not expose provider errors or customer content in logs', async () => {
    const error = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const send = vi
      .fn()
      .mockResolvedValue(new Response(reset.resetUrl, { status: 429 }));
    vi.stubGlobal('fetch', send);

    await sendReset('unit-test-key');

    expect(error).toHaveBeenCalledWith(
      'Resend password reset email failed (HTTP 429)',
    );
    expect(send).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});
