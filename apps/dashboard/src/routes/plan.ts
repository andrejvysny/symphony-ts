/**
 * Plan mode (the read-only "Plan" track on Backlog tickets), scoped to one project.
 * Every action returns its result object with 200 on success and 409 on a rejection carrying a
 * `reason`, so the client can render the reason inline instead of treating it as an error.
 */

import type { DashboardHost, PlanTextAnchor } from '@symphony/core';
import type { FastifyInstance, RouteGenericInterface } from 'fastify';
import { PROJECT_PREFIX as P, scopedRouter, type ProjectParams } from '../lib/project-scope.js';
import { attempt, errorBody } from '../lib/validate.js';

type IssueParams = ProjectParams & { id: string };

interface PlanRoute extends RouteGenericInterface {
  Params: IssueParams;
}
interface StartRoute extends RouteGenericInterface {
  Params: IssueParams;
  Body: { instructions?: string };
}
interface AnswerRoute extends RouteGenericInterface {
  Params: IssueParams;
  Body: { askId?: string; answers?: Record<string, string | string[]> };
}
interface MarkdownRoute extends RouteGenericInterface {
  Params: IssueParams;
  Body: { markdown?: string };
}
interface CommentRoute extends RouteGenericInterface {
  Params: IssueParams;
  Body: { anchor?: PlanTextAnchor; body?: string };
}
interface ResolveRoute extends RouteGenericInterface {
  Params: IssueParams & { commentId: string };
  Body: { resolved?: boolean };
}

export function registerPlanRoutes(app: FastifyInstance, host: DashboardHost): void {
  const scoped = scopedRouter(app, host);

  scoped.get<PlanRoute>(`${P}/issues/:id/plan`, (source, req, reply) =>
    attempt(reply, 503, 'plan_unavailable', async () =>
      reply.send({ plan: await source.getPlan(req.params.id) }),
    ),
  );

  scoped.post<StartRoute>(`${P}/issues/:id/plan`, (source, req, reply) =>
    attempt(reply, 502, 'plan_start_failed', async () => {
      const raw = typeof req.body?.instructions === 'string' ? req.body.instructions.trim() : '';
      const r = await source.startPlan(req.params.id, raw.length > 0 ? raw : undefined);
      return reply.code(r.started ? 200 : 409).send(r);
    }),
  );

  scoped.post<AnswerRoute>(`${P}/issues/:id/plan/answer`, (source, req, reply) => {
    const askId = req.body?.askId;
    const answers = req.body?.answers;
    if (!askId || typeof answers !== 'object' || answers === null)
      return reply.code(400).send(errorBody('missing_answer'));
    return attempt(reply, 502, 'plan_answer_failed', async () => {
      const r = await source.answerPlanQuestion(req.params.id, askId, answers);
      return reply.code(r.ok ? 200 : 409).send(r);
    });
  });

  scoped.post<PlanRoute>(`${P}/issues/:id/plan/revise`, (source, req, reply) =>
    attempt(reply, 502, 'plan_revise_failed', async () => {
      const r = await source.revisePlan(req.params.id);
      return reply.code(r.ok ? 200 : 409).send(r);
    }),
  );

  scoped.put<MarkdownRoute>(`${P}/issues/:id/plan/markdown`, (source, req, reply) => {
    const markdown = req.body?.markdown;
    if (typeof markdown !== 'string') return reply.code(400).send(errorBody('missing_markdown'));
    return attempt(reply, 502, 'plan_edit_failed', async () => {
      const r = await source.editPlan(req.params.id, markdown);
      return reply.code(r.ok ? 200 : 409).send(r);
    });
  });

  scoped.post<CommentRoute>(`${P}/issues/:id/plan/comments`, (source, req, reply) => {
    const anchor = req.body?.anchor;
    const body = req.body?.body;
    if (!anchor || typeof anchor.exact !== 'string' || !body || !body.trim())
      return reply.code(400).send(errorBody('invalid_comment'));
    return attempt(reply, 502, 'plan_comment_failed', async () =>
      reply.code(201).send(await source.addPlanComment(req.params.id, anchor, body)),
    );
  });

  scoped.patch<ResolveRoute>(`${P}/issues/:id/plan/comments/:commentId`, (source, req, reply) => {
    const resolved = req.body?.resolved;
    if (typeof resolved !== 'boolean') return reply.code(400).send(errorBody('missing_resolved'));
    return attempt(reply, 502, 'plan_resolve_failed', async () =>
      reply.send(await source.resolvePlanComment(req.params.id, req.params.commentId, resolved)),
    );
  });

  scoped.post<PlanRoute>(`${P}/issues/:id/plan/approve`, (source, req, reply) =>
    attempt(reply, 502, 'plan_approve_failed', async () => {
      const r = await source.approvePlan(req.params.id);
      return reply.code(r.approved ? 200 : 409).send(r);
    }),
  );

  scoped.post<PlanRoute>(`${P}/issues/:id/plan/cancel`, (source, req, reply) =>
    attempt(reply, 502, 'plan_cancel_failed', async () =>
      reply.send(await source.cancelPlan(req.params.id)),
    ),
  );
}
