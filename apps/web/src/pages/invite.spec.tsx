/**
 * AUTH.16 convite flow states (web-07): valid landing, expired link,
 * email-exists → login prompt, and the happy signup ending logged in.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { onlineManager } from '@tanstack/react-query';
import { vi } from 'vitest';
import {
  defaultHandlers,
  http,
  HttpResponse,
  makeAuthSession,
  makeInviteLanding,
  makeMeResponse,
  makeMembership,
  problemResponse,
} from '@tatame/shared/testing';
import { renderRoute } from '../test/render-route';
import { server } from '../test/setup';

const TOKEN = 'invite-token-123';

describe('convite flow', () => {
  it('renders the branded landing with the inherited bindings', async () => {
    server.use(
      http.get('/v1/public/invites/{token}', ({ response }) =>
        response(200).json(makeInviteLanding()),
      ),
    );

    renderRoute(`/convite/${TOKEN}`);

    expect(
      await screen.findByText(
        /Você foi convidado para treinar na Alpha Jiu-Jitsu/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Turma vinculada')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Aceitar convite' }),
    ).toBeInTheDocument();
  });

  it('shows the friendly error state for an expired or used-up link', async () => {
    server.use(
      http.get('/v1/public/invites/{token}', ({ response }) =>
        response.untyped(
          problemResponse(
            410,
            'invite.invalid_or_expired',
            'Invite is expired',
          ),
        ),
      ),
    );

    renderRoute(`/convite/${TOKEN}`);

    expect(await screen.findByText('Convite indisponível')).toBeInTheDocument();
    expect(
      screen.getByText(/Este convite expirou ou já foi utilizado/),
    ).toBeInTheDocument();
  });

  it('shows the not-found error state for an unknown link', async () => {
    server.use(
      http.get('/v1/public/invites/{token}', ({ response }) =>
        response.untyped(
          problemResponse(404, 'invite.invalid_or_expired', 'Invite not found'),
        ),
      ),
    );

    renderRoute(`/convite/${TOKEN}`);

    expect(await screen.findByText('Convite indisponível')).toBeInTheDocument();
    expect(
      screen.getByText(/Não encontramos este convite/),
    ).toBeInTheDocument();
  });

  it('lets a visitor retry a temporary lookup failure on the same link', async () => {
    server.use(
      http.get('/v1/public/invites/{token}', ({ response }) =>
        response.untyped(problemResponse(503, 'internal.error')),
      ),
    );

    renderRoute(`/convite/${TOKEN}`);
    const user = userEvent.setup();
    const retry = await screen.findByRole('button', {
      name: 'Tentar novamente',
    });
    expect(screen.queryByText('Convite indisponível')).not.toBeInTheDocument();

    server.use(
      http.get('/v1/public/invites/{token}', ({ response }) =>
        response(200).json(makeInviteLanding()),
      ),
    );
    await user.click(retry);
    expect(
      await screen.findByRole('button', { name: 'Aceitar convite' }),
    ).toBeInTheDocument();
  });

  it('shows a recovery action after an invitation lookup times out', async () => {
    const schedule = globalThis.setTimeout;
    server.use(
      http.get('/v1/public/invites/{token}', async ({ response }) => {
        await new Promise<void>((resolve) => schedule(resolve, 50));
        return response(200).json(makeInviteLanding());
      }),
    );
    const timeout = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((handler, delay, ...args) =>
        schedule(handler, delay === 10_000 ? 0 : delay, ...args),
      );
    try {
      renderRoute(`/convite/${TOKEN}`);

      expect(
        await screen.findByRole('button', { name: 'Tentar novamente' }),
      ).toBeInTheDocument();
      expect(timeout).toHaveBeenCalledWith(expect.any(Function), 10_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it('times out when response headers arrive before a stalled invitation body', async () => {
    const schedule = globalThis.setTimeout;
    let headersSent = false;
    server.use(
      http.get('/v1/public/invites/{token}', ({ request }) => {
        headersSent = true;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{'));
            request.signal.addEventListener(
              'abort',
              () =>
                controller.error(new DOMException('Timed out', 'AbortError')),
              { once: true },
            );
          },
        });
        return new HttpResponse(body, {
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    const timeout = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((handler, delay, ...args) =>
        schedule(handler, delay === 10_000 ? 80 : delay, ...args),
      );
    try {
      renderRoute(`/convite/${TOKEN}`);

      expect(
        await screen.findByRole('button', { name: 'Tentar novamente' }),
      ).toBeInTheDocument();
      expect(headersSent).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });

  it('announces retry guidance when an invitation is opened offline', async () => {
    const wasOnline = onlineManager.isOnline();
    server.use(
      http.get('/v1/public/invites/{token}', () => HttpResponse.error()),
    );
    onlineManager.setOnline(false);
    try {
      renderRoute(`/convite/${TOKEN}`);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Não foi possível carregar o convite',
      );
      expect(
        screen.getByRole('button', { name: 'Tentar novamente' }),
      ).toBeEnabled();
    } finally {
      onlineManager.setOnline(wasOnline);
    }
  });

  async function fillSignup() {
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: 'Aceitar convite' }),
    );
    await user.type(screen.getByLabelText('Nome completo'), 'Novo Aluno');
    await user.type(screen.getByLabelText('Email'), 'novo@tatame.dev');
    await user.type(screen.getByLabelText('Criar senha'), 'SenhaForte!123');
    await user.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(await screen.findByText('Resumo do vínculo')).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: 'Criar conta e entrar' }),
    );
    return user;
  }

  it('completes the signup and ends logged in (success screen)', async () => {
    const student = makeMembership({ role: 'student' });
    server.use(
      http.get('/v1/public/invites/{token}', ({ response }) =>
        response(200).json(makeInviteLanding()),
      ),
      http.post('/v1/public/invites/{token}/accept', ({ response }) =>
        response(201).json({
          ...makeAuthSession({
            memberships: [student],
            user: { email: 'novo@tatame.dev', fullName: 'Novo Aluno' },
          }),
          refreshToken: 'body-refresh-token',
        }),
      ),
      http.get('/v1/auth/me', ({ response }) =>
        response(200).json(
          makeMeResponse({
            memberships: [student],
            user: { email: 'novo@tatame.dev', fullName: 'Novo Aluno' },
          }),
        ),
      ),
    );

    const { router } = renderRoute(`/convite/${TOKEN}`);
    const user = await fillSignup();

    expect(await screen.findByText('Bem-vindo ao tatame')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Continuar' }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/baixe-o-app'),
    );
  });

  it('409 email-exists routes through the login prompt path', async () => {
    server.use(
      http.get('/v1/public/invites/{token}', ({ response }) =>
        response(200).json(makeInviteLanding()),
      ),
      http.post('/v1/public/invites/{token}/accept', ({ response }) =>
        response.untyped(problemResponse(409, 'invite.email_exists')),
      ),
    );

    const { router } = renderRoute(`/convite/${TOKEN}`);
    const user = await fillSignup();

    expect(await screen.findByText('Você já tem conta')).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: 'Entrar e aceitar convite' }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(router.state.location.search).toBe(
      `?next=${encodeURIComponent(`/convite/${TOKEN}`)}`,
    );
  });

  it('authenticated visitor accepts by attaching the membership to the account', async () => {
    const admin = makeMembership({ role: 'admin' });
    const session = makeMeResponse({ memberships: [admin] });
    server.use(
      http.get('/v1/public/invites/{token}', ({ response }) =>
        response(200).json(makeInviteLanding()),
      ),
      http.post('/v1/invites/{token}/accept', ({ response }) =>
        response(201).json({
          membershipId: '018f0000-0000-7000-8000-00000000fff1',
          tenantId: '018f0000-0000-7000-8000-00000000a1fa',
          role: 'student',
        }),
      ),
      ...defaultHandlers(),
    );

    renderRoute(`/convite/${TOKEN}`, { session });
    const user = userEvent.setup();

    await user.click(
      await screen.findByRole('button', {
        name: `Aceitar como ${session.user.fullName}`,
      }),
    );

    expect(await screen.findByText('Bem-vindo ao tatame')).toBeInTheDocument();
  });
});
