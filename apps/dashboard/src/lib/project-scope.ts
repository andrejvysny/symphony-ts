/**
 * Project scoping for the v2 API: every per-project route lives under `/api/v1/projects/:projectId/`
 * and resolves that id to a live {@link ProjectSource} before the handler runs.
 *
 * The two failure modes are deliberately distinct so the UI can react differently:
 *   - the project exists but has no runtime → **409 `project_not_open`** (offer "Open project");
 *   - nothing by that id is known at all    → **404 `project_not_found`**.
 */

import type { DashboardHost, ProjectSource } from '@symphony/core';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
  RouteGenericInterface,
  RouteOptions,
} from 'fastify';
import { errorBody } from './validate.js';

/** Every scoped route carries at least the project id. */
export interface ProjectParams {
  projectId: string;
}

/** The default route generic: just the project id. */
export interface ProjectRoute extends RouteGenericInterface {
  Params: ProjectParams;
}

/** The route prefix every per-project endpoint hangs off. */
export const PROJECT_PREFIX = '/api/v1/projects/:projectId';

/** A handler that is only ever called with an OPEN project's source. */
export type ScopedHandler<T extends RouteGenericInterface> = (
  source: ProjectSource,
  req: FastifyRequest<T>,
  reply: FastifyReply,
) => unknown;

/** Wrap a handler so it only ever sees an OPEN project, 409/404-ing otherwise. */
export function withProject<T extends RouteGenericInterface = ProjectRoute>(
  host: DashboardHost,
  handler: ScopedHandler<T>,
): (req: FastifyRequest<T>, reply: FastifyReply) => Promise<unknown> {
  return async (req, reply) => {
    // `T['Params']` is opaque inside a generic function; every scoped route carries `projectId`.
    const { projectId } = req.params as ProjectParams;
    const source = host.project(projectId);
    if (source) return handler(source, req, reply);
    const known = host.knows(projectId);
    return reply.code(known ? 409 : 404).send(
      errorBody(known ? 'project_not_open' : 'project_not_found', undefined, {
        project_id: projectId,
      }),
    );
  };
}

/** `app`-shaped registrar whose handlers are project-scoped. One generic per call site. */
export interface ScopedRouter {
  get<T extends RouteGenericInterface = ProjectRoute>(url: string, h: ScopedHandler<T>): void;
  post<T extends RouteGenericInterface = ProjectRoute>(url: string, h: ScopedHandler<T>): void;
  put<T extends RouteGenericInterface = ProjectRoute>(url: string, h: ScopedHandler<T>): void;
  patch<T extends RouteGenericInterface = ProjectRoute>(url: string, h: ScopedHandler<T>): void;
  delete<T extends RouteGenericInterface = ProjectRoute>(url: string, h: ScopedHandler<T>): void;
}

/** Fastify's handler type for a given route generic (its return type is schema-derived). */
type RouteHandlerFor<T extends RouteGenericInterface> = RouteOptions<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  T
>['handler'];

export function scopedRouter(app: FastifyInstance, host: DashboardHost): ScopedRouter {
  const on =
    (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE') =>
    <T extends RouteGenericInterface>(url: string, handler: ScopedHandler<T>): void => {
      // The wrapper returns `unknown` (whatever the handler produced); fastify derives a narrower
      // return type from the — absent — response schema, so the cast is purely structural.
      app.route<T>({
        method,
        url,
        handler: withProject<T>(host, handler) as unknown as RouteHandlerFor<T>,
      });
    };
  return {
    get: on('GET'),
    post: on('POST'),
    put: on('PUT'),
    patch: on('PATCH'),
    delete: on('DELETE'),
  };
}
