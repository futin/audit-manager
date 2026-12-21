import { Global, Module } from '@nestjs/common';

import { DB_DEPS, DbService } from './db.service';

/** The shared database (see DbService), global so any module can register a subsystem. Tests override DB_DEPS. */
@Global()
@Module({
  providers: [{ provide: DB_DEPS, useValue: {} }, DbService],
  exports: [DbService]
})
export class DbModule {}
