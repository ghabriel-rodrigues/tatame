import { Logger, Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import {
  NOTIFICATION_PORT,
  type NotificationPort,
  type PasswordResetNotification,
} from './notification.port.js';

/** Dev/test driver: logs instead of sending — no network, no key. */
class ConsoleNotificationDriver implements NotificationPort {
  private readonly logger = new Logger('Notifications');

  async sendPasswordReset(input: PasswordResetNotification): Promise<void> {
    this.logger.log(
      `[console driver] password-reset for ${input.to}: ${input.resetUrl} (${input.deepLink})`,
    );
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Resend driver over plain HTTPS (no SDK dependency). Only wired when
 * RESEND_API_KEY is present; failures are logged, never thrown into the
 * request path (forgot-password answers 202 regardless).
 */
class ResendNotificationDriver implements NotificationPort {
  private readonly logger = new Logger('Notifications');

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async sendPasswordReset(input: PasswordResetNotification): Promise<void> {
    const web = escapeHtml(input.resetUrl);
    const mobile = escapeHtml(input.deepLink);
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: AbortSignal.timeout(3_000),
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: this.from,
          to: [input.to],
          subject: 'Tatame — redefinição de senha',
          html: [
            `<p>Olá, ${escapeHtml(input.fullName)}.</p>`,
            '<p>Recebemos um pedido para redefinir sua senha. O link vale por 1 hora e só pode ser usado uma vez.</p>',
            `<p><a href="${web}">Redefinir senha</a></p>`,
            `<p>No celular, abra: <a href="${mobile}">${mobile}</a></p>`,
            '<p>Se você não pediu isso, ignore este e-mail.</p>',
          ].join('\n'),
        }),
      });
      if (!response.ok) {
        this.logger.error(
          `Resend password reset email failed (HTTP ${response.status})`,
        );
      }
    } catch {
      this.logger.error('Resend password reset email request failed');
    }
  }
}

@Module({
  providers: [
    {
      provide: NOTIFICATION_PORT,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): NotificationPort => {
        if (config.resendApiKey) {
          return new ResendNotificationDriver(
            config.resendApiKey,
            config.resendFromEmail,
          );
        }
        if (!config.isProduction) return new ConsoleNotificationDriver();
        new Logger('Notifications').warn(
          'Password reset email delivery is not configured',
        );
        return { sendPasswordReset: async () => {} };
      },
    },
  ],
  exports: [NOTIFICATION_PORT],
})
export class NotificationsModule {}
