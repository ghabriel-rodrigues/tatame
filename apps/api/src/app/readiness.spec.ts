import { EventEmitter } from 'node:events';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

describe('API readiness', () => {
  let app: INestApplication;
  let probe: ReturnType<typeof vi.fn>;
  let pool: EventEmitter;
  let platformPool: EventEmitter;

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://localhost:1/readiness_test');
    vi.stubEnv('JWT_ACCESS_SECRET', 'local-test-signing-material-32-bytes');
    const { AppModule } = await import('./app.module.js');
    const { configureApp } = await import('./setup.js');
    const { APP_DB, PLATFORM_DB } = await import('../infra/db/db.module.js');
    probe = vi.fn();
    pool = Object.assign(new EventEmitter(), { query: probe });
    platformPool = new EventEmitter();
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_DB)
      .useValue({ pool, close: async () => {} })
      .overrideProvider(PLATFORM_DB)
      .useValue({ pool: platformPool, close: async () => {} })
      .compile();
    app = module.createNestApplication({ logger: false });
    configureApp(app);
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  async function getReadiness() {
    const origin = await app.getUrl();
    return fetch(`${origin}/readyz`);
  }

  beforeEach(() => {
    probe.mockReset();
  });

  it('returns ready and disables caching after a database round trip', async () => {
    probe.mockResolvedValueOnce(undefined);

    const response = await getReadiness();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ready' });
    expect(probe).toHaveBeenCalledExactlyOnceWith({
      text: 'SELECT 1',
      query_timeout: 1_500,
    });
  });

  it('returns a generic 503 when the database query rejects', async () => {
    probe.mockRejectedValueOnce(new Error('private database diagnostics'));

    const response = await getReadiness();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private database diagnostics');
  });

  it('handles pool errors without logging driver diagnostics', () => {
    const log = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    try {
      expect(() =>
        pool.emit('error', new Error('private driver details')),
      ).not.toThrow();
      expect(() =>
        platformPool.emit('error', new Error('private driver details')),
      ).not.toThrow();
      expect(log.mock.calls).toEqual([
        ['Application database pool connection failed'],
        ['Platform database pool connection failed'],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('bounds slow probes and shares database work between requests', async () => {
    let finish = () => {};
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    probe.mockReturnValueOnce(pending);

    try {
      const responses = await Promise.all([getReadiness(), getReadiness()]);
      expect(responses.map((response) => response.status)).toEqual([503, 503]);
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      finish();
    }
  });

  it('keeps the readiness probe out of the generated client contract', async () => {
    const response = await fetch(`${await app.getUrl()}/docs-json`);
    expect(response.status).toBe(200);
    expect((await response.json()).paths).not.toHaveProperty('/readyz');
  });
});
