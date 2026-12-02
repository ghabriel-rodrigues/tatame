import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useNavigate } from 'react-router';
import { BrandLogo, Card, TatameButton } from '@tatame/design-system';
import { logout, useAuth } from '../auth/auth-store';
import { PhoneCanvas } from '../components/PhoneCanvas';

function storeUrl(
  value: string | undefined,
  hosts: readonly string[],
): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      hosts.includes(url.host)
      ? url
      : null;
  } catch {
    return null;
  }
}

export function DownloadAppPage() {
  const navigate = useNavigate();
  const { status } = useAuth();
  const ios = storeUrl(import.meta.env.VITE_IOS_APP_URL, [
    'apps.apple.com',
    'testflight.apple.com',
  ]);
  const android = storeUrl(import.meta.env.VITE_ANDROID_APP_URL, [
    'play.google.com',
  ]);

  return (
    <PhoneCanvas>
      <BrandLogo size="md" boxed />
      <Typography
        component="h1"
        variant="h3"
        sx={{
          fontSize: 26,
          fontWeight: 700,
          marginTop: '20px',
          color: 'var(--fg-1)',
        }}
      >
        Baixe o app do Tatame
      </Typography>
      <Typography sx={{ fontSize: 14, marginTop: '6px', color: 'var(--fg-3)' }}>
        Check-in, agenda e graduação ficam no aplicativo.{' '}
        {status === 'authed' ? 'Entre com o mesmo email e senha.' : null}
      </Typography>

      <Stack spacing="12px" sx={{ marginTop: '28px' }}>
        <Card variant="tinted">
          <Typography sx={{ fontSize: 13.5, color: 'var(--fg-2)' }}>
            O painel web é exclusivo para administração da academia e para a
            equipe da plataforma.
          </Typography>
        </Card>
        {ios && (
          <TatameButton
            href={ios.href}
            size="lg"
            fullWidth
            label={
              ios.hostname === 'testflight.apple.com'
                ? 'Abrir no TestFlight'
                : 'Baixar na App Store'
            }
          />
        )}
        {android && (
          <TatameButton
            href={android.href}
            variant={ios ? 'secondary' : 'primary'}
            size="lg"
            fullWidth
            label="Baixar no Google Play"
          />
        )}
        {(!ios || !android) && (
          <Typography sx={{ fontSize: 14, color: 'var(--fg-2)' }}>
            Se o link do seu aparelho não aparecer aqui, peça à sua academia as
            instruções de instalação.
          </Typography>
        )}
        <Box
          sx={{ display: 'flex', justifyContent: 'center', marginTop: '6px' }}
        >
          {status === 'authed' ? (
            <TatameButton
              variant="ghost"
              size="sm"
              label="Sair"
              onPress={() => {
                void logout().then(() => navigate('/login', { replace: true }));
              }}
            />
          ) : (
            <TatameButton
              variant="ghost"
              size="sm"
              label="Voltar ao login"
              onPress={() => navigate('/login')}
            />
          )}
        </Box>
      </Stack>
    </PhoneCanvas>
  );
}

export default DownloadAppPage;
