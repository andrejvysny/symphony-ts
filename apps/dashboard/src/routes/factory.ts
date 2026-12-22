/**
 * Factory runs: one specification driven to verified, integrated code, scoped to one project. A
 * refused action answers 409 with the reason, like plan and sequence mode.
 */

import type { DashboardHost, FactoryAction } from '@symphony/core';
import type { FastifyInstance, RouteGenericInterface } from 'fastify';
import { PROJECT_PREFIX as P, scopedRouter, type ProjectParams } from '../lib/project-scope.js';
import { sseStream } from '../lib/sse.js';
import { attempt, errorBody } from '../lib/validate.js';

interface StartRoute extends RouteGenericInterface {
  Params: ProjectParams;
  Body: { spec?: unknown; spec_name?: unknown; auto_approve?: unknown };
}
interface RunRoute extends RouteGenericInterface {
  Params: ProjectParams & { runId: string };
}
interface LogRoute extends RouteGenericInterface {
  Params: ProjectParams & { stage: string };
}

const ACTIONS: readonly FactoryAction[] = ['approve', 'pause', 'resume', 'cancel'];

export function registerFactoryRoutes(app: FastifyInstance, host: DashboardHost): void {
  const scoped = scopedRouter(app, host);

  scoped.get(`${P}/factory`, (source, _req, reply) =>
    attempt(reply, 502, 'factory_unavailable', async () =>
      reply.send({ runs: await source.listFactories() }),
    ),
  );

  // The specification travels as text: the server never reads a path a client names.
  scoped.post<StartRoute>(`${P}/factory`, (source, req, reply) => {
    const b = req.body ?? {};
    if (typeof b.spec !== 'string' || b.spec.trim() === '')
      return reply.code(400).send(errorBody('missing_spec'));
    const spec = b.spec;
    const specName =
      typeof b.spec_name === 'string' && b.spec_name.trim() ? b.spec_name.trim() : 'specification';
    return attempt(reply, 502, 'factory_start_failed', async () => {
      const r = await source.startFactory({
        spec,
        specName,
        ...(typeof b.auto_approve === 'boolean' ? { autoApprove: b.auto_approve } : {}),
      });
      return reply.code(r.ok ? 201 : 409).send(r);
    });
  });

  scoped.get<RunRoute>(`${P}/factory/:runId`, (source, req, reply) =>
    attempt(reply, 502, 'factory_unavailable', async () => {
      const detail = await source.getFactory(req.params.runId);
      return detail ? reply.send(detail) : reply.code(404).send(errorBody('factory_run_not_found'));
    }),
  );

  for (const action of ACTIONS)
    scoped.post<RunRoute>(`${P}/factory/:runId/${action}`, (source, req, reply) =>
      attempt(reply, 502, `factory_${action}_failed`, async () => {
        const r = await source.factoryAction(req.params.runId, action);
        return reply.code(r.ok ? 200 : 409).send(r);
      }),
    );

  /** Live log (SSE) of one planner / verifier / auditor session. */
  scoped.get<LogRoute>(`${P}/factory-stages/:stage/logs`, (source, req, reply) => {
    sseStream(req, reply, (sse) => source.subscribeLogs(req.params.stage, (ev) => sse.data(ev)));
    return reply;
  });
}
