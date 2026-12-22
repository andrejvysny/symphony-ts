/** The quality pipeline of one project: its agents, what they are doing, and ticket previews. */

import type { DashboardHost } from '@symphony/core';
import type { FastifyInstance, RouteGenericInterface } from 'fastify';
import { PROJECT_PREFIX as P, scopedRouter, type ProjectParams } from '../lib/project-scope.js';
import { attempt, errorBody } from '../lib/validate.js';

interface SettingsRoute extends RouteGenericInterface {
  Params: ProjectParams;
  Body: unknown;
}
interface IssueRoute extends RouteGenericInterface {
  Params: ProjectParams & { id: string };
}

export function registerPipelineRoutes(app: FastifyInstance, host: DashboardHost): void {
  const scoped = scopedRouter(app, host);

  scoped.get(`${P}/pipeline`, (source, _req, reply) =>
    attempt(reply, 502, 'pipeline_unavailable', () => source.pipeline()),
  );

  /** JSON merge patch of the `pipeline` settings; the config schema validates it. */
  scoped.patch<SettingsRoute>(`${P}/pipeline`, (source, req, reply) => {
    const { body } = req;
    if (typeof body !== 'object' || body === null || Array.isArray(body))
      return reply.code(400).send(errorBody('invalid_patch'));
    return attempt(reply, 400, 'invalid_pipeline_settings', async () => {
      await host.updatePipeline(req.params.projectId, body as Record<string, unknown>);
      return source.pipeline();
    });
  });

  scoped.post<IssueRoute>(`${P}/issues/:id/preview`, (source, req, reply) =>
    attempt(reply, 502, 'preview_failed', async () => {
      const r = await source.startPreview(req.params.id);
      return reply.code(r.ok ? 200 : 409).send(r);
    }),
  );

  scoped.delete<IssueRoute>(`${P}/issues/:id/preview`, (source, req, reply) =>
    attempt(reply, 502, 'preview_failed', () => source.stopPreview(req.params.id)),
  );
}
