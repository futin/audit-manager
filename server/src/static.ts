import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ServeStaticModule } from '@nestjs/serve-static';
import type { DynamicModule } from '@nestjs/common';

import { REPO_ROOT } from './skill/skill';

export const CLIENT_DIST = join(REPO_ROOT, 'client', 'dist');

/**
 * The client bundle is built by a separate toolchain. Until it exists, registering ServeStaticModule would install a catch-all handler with nothing
 * behind it, so the module is registered conditionally and the server stays useful (the API) on its own. `distDir` is a parameter so the decision is
 * testable without depending on whether a bundle happens to be built in the working tree.
 */
export function clientDistModules(distDir: string = CLIENT_DIST): DynamicModule[] {
  if (!existsSync(join(distDir, 'index.html'))) {
    console.warn(`no client bundle at ${distDir} — serving the API only`);
    return [];
  }
  return [
    ServeStaticModule.forRoot({
      rootPath: distDir,
      // Express 5 path syntax, which is what Nest 11 ships. Without it the SPA fallback would answer /api/* with index.html.
      exclude: ['/api/{*path}']
    })
  ];
}
