import type { NestApplicationOptions } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

/**
 * Nest's default body-parser setup wires express's json/urlencoded parsers before `main.ts` gets a chance to touch them. `bodyParser: false` at creation
 * time defers that wiring to `configureApp`, below, which installs the parser this app actually wants.
 */
export const APP_OPTIONS: NestApplicationOptions = { bodyParser: false };

/**
 * The one setup both `main.ts` and every e2e suite call, so the behaviour under test is the behaviour the running server has: the `api` prefix (the only
 * routes besides the static client) and the JSON body parser, at express's own default size, which is ample for board settings.
 */
export function configureApp(app: NestExpressApplication): void {
  app.setGlobalPrefix('api');
  app.useBodyParser('json');
}
