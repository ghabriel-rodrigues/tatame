import {
  Controller,
  Get,
  Header,
  Inject,
  ServiceUnavailableException,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { DbHandle } from '@tatame/db';
import { sql } from 'drizzle-orm';
import { Public } from '../common/decorators.js';
import { APP_DB } from '../infra/db/db.module.js';

@ApiExcludeController()
@Public()
@Controller({ path: 'readyz', version: VERSION_NEUTRAL })
export class ReadinessController {
  private probe: Promise<unknown> | undefined;

  constructor(@Inject(APP_DB) private readonly appDb: DbHandle) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async ready() {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      // While Postgres is stalled, subsequent checks reuse the pending probe.
      this.probe ??= this.appDb.db.execute(sql`select 1`).finally(() => {
        this.probe = undefined;
      });
      await Promise.race([
        this.probe,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error('Readiness deadline')),
            2000,
          );
        }),
      ]);
      return { status: 'ready' };
    } catch {
      throw new ServiceUnavailableException('API is not ready');
    } finally {
      clearTimeout(deadline);
    }
  }
}
