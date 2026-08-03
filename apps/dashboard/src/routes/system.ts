/**
 * Host-wide (project-independent) endpoints: server identity, host capabilities, global settings,
 * usage limits, the activity badge, the v2 event stream, attachment files and the global
 * terminate-all.
 */

import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DashboardEvent, DashboardHost, SettingsPatch } from '@symphony/core';
import type { FastifyInstance } from 'fastify';
import { sseStream } from '../lib/sse.js';
import {
  attempt,
  errorBody,
  methodNotAllowed,
  OTHER_METHODS,
  UPLOAD_CONTENT_TYPES,
} from '../lib/validate.js';

/** The wire contract version this server speaks. Bumped only on a breaking API change. */
export const API_VERSION = 2;

/** Stable for the lifetime of the process: a client that sees a new one must resync from scratch. */
export const SERVER_ID = randomUUID();

/**
 * The published version, read from the nearest package.json. The path differs between the source
 * tree (`src/routes/…`), this package's bundle (`dist/index.js`) and the CLI bundle that inlines it
 * (`apps/cli/dist/main.js`), so try both depths and take the first that carries a version.
 */
function resolveServerVersion(): string {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const raw = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
      const pkg = JSON.parse(raw) as { version?: string };
      if (typeof pkg.version === 'string' && pkg.version.length > 0) return pkg.version;
    } catch {
      // try the next candidate
    }
  }
  return '0.0.0-unknown';
}

const SERVER_VERSION = resolveServerVersion();

/**
 * Fan one `DashboardHost` event subscription out to every connected SSE client, stamping each event
 * with a process-monotonic sequence number. One upstream subscription (rather than one per client)
 * keeps `seq` identical for everyone, and lets the host drop its board subscriptions when the last
 * dashboard tab closes.
 */
interface EventHub {
  seq(): number;
  subscribe(cb: (seq: number, ev: DashboardEvent) => void): () => void;
}

function createEventHub(host: DashboardHost): EventHub {
  const listeners = new Set<(seq: number, ev: DashboardEvent) => void>();
  let seq = 0;
  let detach: (() => void) | undefined;
  return {
    seq: () => seq,
    subscribe(cb) {
      listeners.add(cb);
      detach ??= host.subscribeEvents((ev) => {
        seq += 1;
        for (const listener of listeners) listener(seq, ev);
      });
      return () => {
        listeners.delete(cb);
        if (listeners.size === 0) {
          detach?.();
          detach = undefined;
        }
      };
    },
  };
}

export function registerSystemRoutes(app: FastifyInstance, host: DashboardHost): void {
  const hub = createEventHub(host);

  // ---- identity ----
  app.get('/api/v1/system', async () => ({
    api_version: API_VERSION,
    server_version: SERVER_VERSION,
    node: process.version,
    uptime_s: Math.round(process.uptime()),
  }));
  app.route({ method: [...OTHER_METHODS], url: '/api/v1/system', handler: methodNotAllowed });

  app.get('/api/v1/capabilities', async () => host.capabilities());
  app.route({ method: [...OTHER_METHODS], url: '/api/v1/capabilities', handler: methodNotAllowed });

  app.get('/api/v1/activity', async () => host.activity());
  app.route({ method: [...OTHER_METHODS], url: '/api/v1/activity', handler: methodNotAllowed });

  // ---- settings ----
  app.get('/api/v1/settings', async (_req, reply) =>
    attempt(reply, 503, 'settings_unavailable', () => host.getSettings()),
  );

  app.patch<{ Body: SettingsPatch }>('/api/v1/settings', async (req, reply) => {
    const patch = req.body ?? {};
    if (!patch.agent && !patch.polling && !patch.workspace && !patch.plan) {
      return reply.code(400).send(errorBody('empty_patch'));
    }
    return attempt(reply, 502, 'settings_update_failed', async () => {
      await host.updateSettings(patch);
      return reply.code(200).send({ ok: true });
    });
  });
  app.route({ method: ['PUT', 'DELETE'], url: '/api/v1/settings', handler: methodNotAllowed });

  // ---- usage limits (per Claude ACCOUNT; `?project=` picks the project whose account to read) ----
  app.get<{ Querystring: { project?: string } }>('/api/v1/usage-limits', async (req, reply) => {
    const projectId = typeof req.query?.project === 'string' ? req.query.project : undefined;
    return attempt(reply, 503, 'usage_limits_unavailable', () => host.getUsageLimits(projectId));
  });
  app.route({ method: [...OTHER_METHODS], url: '/api/v1/usage-limits', handler: methodNotAllowed });

  // ---- global event stream (SSE v2) ----
  app.get('/api/v1/events', (req, reply) => {
    sseStream(req, reply, (sse) => {
      // `hello` carries everything a fresh client needs to render before the first event arrives.
      sse.event('hello', {
        type: 'hello',
        server_id: SERVER_ID,
        api_version: API_VERSION,
        seq: hub.seq(),
        activity: host.activity(),
      });
      return hub.subscribe((seq, ev) => sse.data({ ...ev, seq }));
    });
  });

  // ---- attachment files (local upload store; the path is baked into persisted asset URLs) ----
  app.get<{ Params: { projectKey: string; '*': string } }>(
    '/api/v1/uploads/:projectKey/*',
    async (req, reply) => {
      const abs = host.resolveUpload(req.params.projectKey, req.params['*']);
      if (!abs || !existsSync(abs)) return reply.code(404).send(errorBody('upload_not_found'));
      const type =
        UPLOAD_CONTENT_TYPES[path.extname(abs).toLowerCase()] ?? 'application/octet-stream';
      return reply.type(type).send(createReadStream(abs));
    },
  );

  // ---- global kill switch (every open project) ----
  app.post('/api/v1/sessions/terminate-all', async (_req, reply) =>
    attempt(reply, 502, 'terminate_all_failed', () => host.terminateAll()),
  );
}
