import { screen } from '@testing-library/react';
import { vi } from 'vitest';
import { makeMeResponse, makeMembership } from '@tatame/shared/testing';
import { renderRoute } from '../test/render-route';

describe('mobile distribution', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shows actionable fallback and no account confirmation for a public visitor', () => {
    vi.stubEnv('VITE_IOS_APP_URL', '');
    vi.stubEnv('VITE_ANDROID_APP_URL', '');

    renderRoute('/baixe-o-app');

    expect(screen.getByText(/peça à sua academia/i)).toBeInTheDocument();
    expect(
      screen.queryByText(/sua conta está pronta/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /App Store|Google Play/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /App Store|Google Play/ }),
    ).not.toBeInTheDocument();
  });

  it('shows a real link for each configured mobile store', () => {
    const ios = 'https://apps.apple.com/br/app/tatame/id123456789';
    const android =
      'https://play.google.com/store/apps/details?id=br.com.tatame';
    vi.stubEnv('VITE_IOS_APP_URL', ios);
    vi.stubEnv('VITE_ANDROID_APP_URL', android);

    renderRoute('/baixe-o-app', {
      session: makeMeResponse({
        memberships: [makeMembership({ role: 'student' })],
      }),
    });

    expect(
      screen.getByRole('link', { name: 'Baixar na App Store' }),
    ).toHaveAttribute('href', ios);
    expect(
      screen.getByRole('link', { name: 'Baixar no Google Play' }),
    ).toHaveAttribute('href', android);
    expect(screen.getByRole('button', { name: 'Sair' })).toBeInTheDocument();
  });

  it('allows TestFlight but does not render unsafe or unknown store URLs', () => {
    const ios = 'https://testflight.apple.com/join/tatame';
    vi.stubEnv('VITE_IOS_APP_URL', ios);
    vi.stubEnv(
      'VITE_ANDROID_APP_URL',
      'https://play.google.com.other.test/app',
    );

    renderRoute('/baixe-o-app');

    expect(
      screen.getByRole('link', { name: 'Abrir no TestFlight' }),
    ).toHaveAttribute('href', ios);
    expect(
      screen.queryByRole('link', { name: /Google Play/ }),
    ).not.toBeInTheDocument();
  });
});
