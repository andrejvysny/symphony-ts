/**
 * The project REGISTRY + open/close lifecycle. Everything here is about a project as a record; the
 * routes that talk to a *running* project live in `project-core.ts` / `issues.ts` / `plan.ts` /
 * `orders.ts` under the same `/api/v1/projects/:projectId` prefix.
 */

import type { CreateProjectInput, DashboardHost, UpdateProjectInput } from '@symphony/core';
import { ProjectHostError } from '@symphony/core';
import type { FastifyInstance } from 'fastify';
import { attempt, errorBody, methodNotAllowed, parseDevServer } from '../lib/validate.js';

/** Machine-readable lifecycle failures the host raises; anything else is an opaque 502. */
const HOST_ERROR_CODES = new Set([
  'not_registered',
  'repo_conflict',
  'key_conflict',
  'project_open',
  'project_not_open',
]);

/**
 * The stable code of a host lifecycle error. Duck-typed as well as `instanceof`, because the error
 * can cross a bundle boundary (the CLI inlines `@symphony/core`).
 */
function hostErrorCode(e: unknown): string | undefined {
  if (e instanceof ProjectHostError) return e.code;
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && HOST_ERROR_CODES.has(code) ? code : undefined;
}

export function registerProjectRoutes(app: FastifyInstance, host: DashboardHost): void {
  // ---- registry ----

  app.get('/api/v1/projects', async (_req, reply) =>
    attempt(reply, 503, 'projects_unavailable', () => host.listProjects()),
  );

  app.post<{ Body: CreateProjectInput & { open?: boolean } }>(
    '/api/v1/projects',
    async (req, reply) => {
      const b = req.body ?? ({} as CreateProjectInput & { open?: boolean });
      if (!b.name || !b.repo) {
        return reply.code(400).send(errorBody('missing_fields'));
      }
      const dev = parseDevServer(b.dev_server);
      return attempt(reply, 502, 'create_project_failed', async () => {
        const created = await host.createProject({
          name: b.name,
          // Optional: `host.createProject` slug-derives a prefix from `name` when this is blank —
          // the create-modal always sends one, but a direct API caller doesn't have to.
          identifier: typeof b.identifier === 'string' ? b.identifier : '',
          repo: b.repo,
          ...(typeof b.config_dir === 'string' && b.config_dir.trim()
            ? { config_dir: b.config_dir.trim() }
            : {}),
          ...(b.env && typeof b.env === 'object' ? { env: b.env } : {}),
          ...(dev ? { dev_server: dev } : {}),
          ...(b.open === true ? { open: true } : {}),
        });
        return reply.code(201).send(created);
      });
    },
  );
  app.route({
    method: ['PUT', 'PATCH', 'DELETE'],
    url: '/api/v1/projects',
    handler: methodNotAllowed,
  });

  app.patch<{ Params: { projectId: string }; Body: UpdateProjectInput }>(
    '/api/v1/projects/:projectId',
    async (req, reply) => {
      const b = req.body ?? {};
      const input: UpdateProjectInput = {};
      if (typeof b.name === 'string' && b.name.trim()) input.name = b.name.trim();
      if (typeof b.repo === 'string' && b.repo.trim()) input.repo = b.repo.trim();
      // config_dir: a string (incl. '' to clear the per-project account) is a valid edit.
      if (typeof b.config_dir === 'string') input.config_dir = b.config_dir.trim();
      if (b.env && typeof b.env === 'object') input.env = b.env;
      // dev_server: null clears; an object with a string `start` sets it. undefined = leave as-is.
      const dev = parseDevServer(b.dev_server);
      if (dev !== undefined) input.dev_server = dev;
      if (Object.keys(input).length === 0) return reply.code(400).send(errorBody('empty_patch'));
      try {
        return reply.code(200).send(await host.updateProject(req.params.projectId, input));
      } catch (e) {
        const code = hostErrorCode(e);
        if (code === 'not_registered')
          return reply.code(404).send(errorBody('project_not_found', (e as Error).message));
        return reply.code(502).send(errorBody('update_project_failed', (e as Error).message));
      }
    },
  );

  app.delete<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId',
    async (req, reply) => {
      try {
        return reply.code(200).send(await host.removeProject(req.params.projectId));
      } catch (e) {
        const code = hostErrorCode(e);
        // An OPEN project must be closed first — the registry row is what the runtime was built from.
        if (code === 'project_open')
          return reply.code(409).send(errorBody('project_open', (e as Error).message));
        if (code === 'not_registered')
          return reply.code(404).send(errorBody('project_not_found', (e as Error).message));
        return reply.code(502).send(errorBody('remove_project_failed', (e as Error).message));
      }
    },
  );

  // ---- lifecycle ----

  app.post<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/open',
    async (req, reply) => {
      return attempt(reply, 502, 'open_project_failed', async () => {
        const res = await host.openProject(req.params.projectId);
        if (res.opened) return reply.code(200).send({ opened: true });
        // The host reports lifecycle refusals as codes rather than throws (repo_conflict, …).
        return reply.code(409).send(errorBody(res.code ?? 'open_failed', res.message));
      });
    },
  );

  app.post<{ Params: { projectId: string }; Body: { mode?: 'graceful' | 'abort' } }>(
    '/api/v1/projects/:projectId/close',
    async (req, reply) => {
      const mode = req.body?.mode === 'abort' ? 'abort' : 'graceful';
      return attempt(reply, 502, 'close_project_failed', () =>
        host.closeProject(req.params.projectId, { mode }),
      );
    },
  );
}
