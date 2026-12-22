import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { DashboardHost } from '@symphony/core';
import { DASHBOARD_HTML } from './html.js';
import {
  errorBody,
  LOOPBACK_HOSTS,
  MAX_FILE_BYTES,
  MAX_JSON_BYTES,
  methodNotAllowed,
  OTHER_METHODS,
} from './lib/validate.js';
import { registerFactoryRoutes } from './routes/factory.js';
import { registerPipelineRoutes } from './routes/pipeline.js';
import { registerIssueRoutes } from './routes/issues.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerPlanRoutes } from './routes/plan.js';
import { registerProjectCoreRoutes } from './routes/project-core.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerSystemRoutes } from './routes/system.js';

export type { DashboardHost } from '@symphony/core';

/** Built Preact client dir (dist/client), resolved relative to the built server (dist/index.js). */
const CLIENT_DIR = fileURLToPath(new URL('./client', import.meta.url));
const HAS_CLIENT = existsSync(`${CLIENT_DIR}/index.html`);

/**
 * The multi-project dashboard API (v2). Routes are registered most-specific first.
 */
export function createDashboardServer(host: DashboardHost): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: MAX_JSON_BYTES,
    // An open dashboard tab holds an event stream that never ends, so waiting for it would hang close.
    forceCloseConnections: true,
  });
  void app.register(multipart, { limits: { fileSize: MAX_FILE_BYTES, files: 10 } });

  // ---- UI ----
  // Serve the built Preact client when present (production); otherwise fall back to the
  // inline single-file dashboard (dev / when the client hasn't been built).
  if (HAS_CLIENT) {
    void app.register(fastifyStatic, { root: CLIENT_DIR, prefix: '/' });
  } else {
    app.get('/', async (_req, reply) => reply.type('text/html').send(DASHBOARD_HTML));
    app.get('/favicon.ico', async (_req, reply) => reply.code(204).send());
  }
  app.route({ method: [...OTHER_METHODS], url: '/', handler: methodNotAllowed });
  app.get('/healthz', async () => ({ status: 'ok' }));

  // ---- API ----
  registerSystemRoutes(app, host);
  registerProjectRoutes(app, host);
  registerProjectCoreRoutes(app, host);
  registerIssueRoutes(app, host);
  registerPlanRoutes(app, host);
  registerOrderRoutes(app, host);
  registerFactoryRoutes(app, host);
  registerPipelineRoutes(app, host);

  app.setNotFoundHandler((_req, reply) => reply.code(404).send(errorBody('not_found')));
  return app;
}

export interface DashboardHandle {
  app: FastifyInstance;
  port: number;
  close: () => Promise<void>;
}

/**
 * Start the dashboard listening on host:port (loopback by default). The dashboard
 * has NO authentication — binding to a non-loopback host is unsafe; we warn via
 * `onNonLoopback` so the caller can log it.
 */
export async function startDashboard(
  source: DashboardHost,
  opts: { port: number; host?: string; onNonLoopback?: (host: string) => void },
): Promise<DashboardHandle> {
  const host = opts.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) opts.onNonLoopback?.(host);
  const app = createDashboardServer(source);
  await app.listen({ port: opts.port, host });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  return { app, port, close: () => app.close() };
}
