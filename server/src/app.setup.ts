import type { NestApplicationOptions } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { hostGuard, originGuard, tailnetWriteGuard } from './host-guard';

/**
 * Nest's default body-parser setup wires express's json/urlencoded parsers before `main.ts` gets a chance to touch them. `bodyParser: false` at creation
 * time defers that wiring to `configureApp`, below, which installs the parser this app actually wants.
 */
export const APP_OPTIONS: NestApplicationOptions = { bodyParser: false };

/**
 * The one setup both `main.ts` and every e2e suite call, so the behaviour under test is the behaviour the running server has: the `api` prefix (the only
 * routes besides the static client), the Host guard (`host-guard.ts`, installed first so it covers every route and runs before any body is parsed — loopback
 * binding alone does not stop DNS rebinding), the tailnet write guard right after it (`tailnetWriteGuard`: a write that came through a forwarding proxy —
 * `pnpm run tailnet` — is refused before any body is parsed unless it is the `AM_TAILNET_LOGIN` owner's, because the API has no authentication and a launch
 * starts an auto-mode agent session), the origin guard after that (`originGuard`: a write whose `Origin` is not the board's own is refused, so a page on
 * another localhost port cannot send one), and the JSON body parser, at express's own default size, which is ample for board settings.
 */
export function configureApp(app: NestExpressApplication): void {
  app.use(hostGuard);
  app.use(tailnetWriteGuard);
  app.use(originGuard);
  app.setGlobalPrefix('api');
  app.useBodyParser('json');
}
