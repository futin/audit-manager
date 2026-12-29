import type { NestExpressApplication } from '@nestjs/platform-express';

type Layer = { route?: { path: string; methods: Record<string, boolean> } };

/**
 * `"<METHOD> <path>"` (`GET /api/rows/:id/state`) for each route the booted app serves under `/api/`, in the order of registration. It reads the running
 * app's own router (Express 5: a layer with a `route` holds that route's path and methods), so a new controller is in the list without being named here.
 */
export function apiRoutes(app: NestExpressApplication): string[] {
  const { router } = app.getHttpAdapter().getInstance() as { router: { stack: Layer[] } };
  return router.stack.flatMap(({ route }) =>
    route?.path.startsWith('/api/') ? Object.keys(route.methods).map((method) => `${method.toUpperCase()} ${route.path}`) : []
  );
}
