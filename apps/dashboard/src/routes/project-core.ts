/**
 * Per-project run state: snapshot, runtime meta, board reads, sessions, refresh and the dev server.
 * Everything here is scoped to ONE open project (`/api/v1/projects/:projectId/…`).
 */

import type { DashboardHost } from '@symphony/core';
import type { FastifyInstance, RouteGenericInterface } from 'fastify';
import { PROJECT_PREFIX as P, scopedRouter, type ProjectParams } from '../lib/project-scope.js';
import { sseStream } from '../lib/sse.js';
import {
  attempt,
  errorBody,
  methodNotAllowed,
  OTHER_METHODS,
  REFRESH_MIN_INTERVAL_MS,
} from '../lib/validate.js';

interface IdentifierRoute extends RouteGenericInterface {
  Params: ProjectParams & { identifier: string };
}
interface SessionRoute extends RouteGenericInterface {
  Params: ProjectParams & { issueId: string };
}

export function registerProjectCoreRoutes(app: FastifyInstance, host: DashboardHost): void {
  const scoped = scopedRouter(app, host);

  // ---- run state ----

  scoped.get(`${P}/state`, (source) => source.snapshot());
  app.route({ method: [...OTHER_METHODS], url: `${P}/state`, handler: methodNotAllowed });

  scoped.get(`${P}/meta`, (source) => source.runtimeInfo());
  app.route({ method: [...OTHER_METHODS], url: `${P}/meta`, handler: methodNotAllowed });

  scoped.get(`${P}/capabilities`, (source) => source.capabilities());
  app.route({ method: [...OTHER_METHODS], url: `${P}/capabilities`, handler: methodNotAllowed });

  // ---- board reads ----

  scoped.get(`${P}/board`, (source, _req, reply) =>
    attempt(reply, 503, 'board_unavailable', () => source.getBoard()),
  );

  scoped.get(`${P}/states`, (source, _req, reply) =>
    attempt(reply, 503, 'states_unavailable', () => source.listStates()),
  );

  scoped.get(`${P}/labels`, (source, _req, reply) =>
    attempt(reply, 503, 'labels_unavailable', () => source.listLabels()),
  );

  /** Resolve a human ticket identifier (SYM-12) to its live run entry. */
  scoped.get<IdentifierRoute>(`${P}/issues/by-identifier/:identifier`, (source, req, reply) => {
    const found = source.findIssue(req.params.identifier);
    if (!found) return reply.code(404).send(errorBody('issue_not_found'));
    return reply.send(found);
  });

  // ---- sessions ----

  scoped.get(`${P}/sessions`, (source) => ({ sessions: source.listSessions() }));

  scoped.post<SessionRoute>(`${P}/sessions/:issueId/terminate`, (source, req) =>
    source.terminate(req.params.issueId),
  );

  scoped.post<SessionRoute>(`${P}/sessions/:issueId/unblock`, (source, req) =>
    source.unblock(req.params.issueId),
  );

  /** This project's kill switch; the host-wide one is `POST /api/v1/sessions/terminate-all`. */
  scoped.post(`${P}/sessions/terminate-all`, (source) => source.terminateAll());

  /** Live agent events for one issue (SSE). */
  scoped.get<SessionRoute>(`${P}/sessions/:issueId/logs`, (source, req, reply) => {
    sseStream(req, reply, (sse) => source.subscribeLogs(req.params.issueId, (ev) => sse.data(ev)));
    return reply;
  });

  // ---- refresh (rate-limited PER PROJECT) ----

  const lastRefreshAt = new Map<string, number>();
  scoped.post(`${P}/refresh`, async (source, req, reply) => {
    const now = Date.now();
    const projectId = req.params.projectId;
    if (now - (lastRefreshAt.get(projectId) ?? 0) < REFRESH_MIN_INTERVAL_MS) {
      return reply.code(429).send(errorBody('rate_limited'));
    }
    lastRefreshAt.set(projectId, now);
    const { coalesced } = await source.requestRefresh();
    return reply.code(202).send({
      queued: true,
      coalesced,
      requested_at: new Date(now).toISOString(),
      operations: ['poll', 'reconcile'],
    });
  });
  app.route({
    method: ['GET', 'PUT', 'PATCH', 'DELETE'],
    url: `${P}/refresh`,
    handler: methodNotAllowed,
  });

  // ---- dev server (start/stop live on the HOST so a change reaches the event bus) ----

  scoped.get(`${P}/dev-server`, (source) => source.devServerStatus());
  app.route({ method: [...OTHER_METHODS], url: `${P}/dev-server`, handler: methodNotAllowed });

  scoped.post(`${P}/dev-server/start`, (_source, req, reply) =>
    attempt(reply, 502, 'dev_server_start_failed', () => host.startDevServer(req.params.projectId)),
  );

  scoped.post(`${P}/dev-server/stop`, (_source, req, reply) =>
    attempt(reply, 502, 'dev_server_stop_failed', () => host.stopDevServer(req.params.projectId)),
  );
}
