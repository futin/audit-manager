import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { AppModule } from './app.module';
import { APP_OPTIONS, configureApp } from './app.setup';

const PORT = Number(process.env.PORT) || 4323;
// Loopback unless told otherwise: the board is never reachable off this machine except through `pnpm run tailnet`. Compose sets HOST=0.0.0.0 inside the
// container, where the host side still publishes the port on 127.0.0.1 only.
const HOST = process.env.HOST || '127.0.0.1';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, APP_OPTIONS);
  configureApp(app);
  await app.listen(PORT, HOST);
  console.log(`audit-manager listening on http://localhost:${PORT}`);
}

// A failed boot must exit non-zero rather than leave a half-started process.
bootstrap().catch((err: unknown) => {
  console.error('audit-manager failed to start:', err);
  process.exit(1);
});
