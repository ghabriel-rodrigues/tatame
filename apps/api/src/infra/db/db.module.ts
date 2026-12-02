import {
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { createAppDb, createPlatformDb, type DbHandle } from '@tatame/db';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';

/**
 * RLS-enforced pool (`tatame_app`). ALL tenant/persona traffic goes through
 * `withTenant` on this handle; the pre-auth SECURITY DEFINER seams are also
 * executed here (they are the only RLS bypass the app role has).
 */
export const APP_DB = Symbol('APP_DB');

/**
 * BYPASSRLS pool (`tatame_platform`). Inject exclusively into platform-scope
 * providers (impersonation mint, platform console) — never into tenant
 * feature services.
 */
export const PLATFORM_DB = Symbol('PLATFORM_DB');

@Injectable()
class DbLifecycle implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(DbLifecycle.name);

  constructor(
    @Inject(APP_DB) private readonly appDb: DbHandle,
    @Inject(PLATFORM_DB) private readonly platformDb: DbHandle,
  ) {}

  onModuleInit(): void {
    this.appDb.pool.on('error', () => {
      this.logger.error('Application database pool connection failed');
    });
    this.platformDb.pool.on('error', () => {
      this.logger.error('Platform database pool connection failed');
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled([this.appDb.close(), this.platformDb.close()]);
  }
}

@Module({
  providers: [
    {
      provide: APP_DB,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): DbHandle =>
        createAppDb(config.databaseUrl, {
          // Test containers connect as superuser; SET ROLE still applies RLS
          // because tatame_app is NOBYPASSRLS.
          max: 10,
          connectionTimeoutMillis: 5_000,
        }),
    },
    {
      provide: PLATFORM_DB,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): DbHandle =>
        createPlatformDb(config.databaseUrl, { max: 5 }),
    },
    DbLifecycle,
  ],
  exports: [APP_DB, PLATFORM_DB],
})
export class DbModule {}
