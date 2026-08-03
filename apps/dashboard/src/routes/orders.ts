/**
 * Sequence (order) mode: an LLM-proposed dispatch order over a SUBSET of Backlog tickets, scoped to
 * one project. Mirrors plan mode's 200/409 result convention.
 */

import type { DashboardHost } from '@symphony/core';
import type { FastifyInstance, RouteGenericInterface } from 'fastify';
import { PROJECT_PREFIX as P, scopedRouter, type ProjectParams } from '../lib/project-scope.js';
import { sseStream } from '../lib/sse.js';
import { attempt, errorBody } from '../lib/validate.js';

type RunParams = ProjectParams & { runId: string };

interface StartRoute extends RouteGenericInterface {
  Params: ProjectParams;
  Body: { ticketIds?: unknown; instructions?: unknown };
}
interface RunRoute extends RouteGenericInterface {
  Params: RunParams;
}
interface AnswerRoute extends RouteGenericInterface {
  Params: RunParams;
  Body: { askId?: string; answers?: Record<string, string | string[]> };
}
interface ReRunRoute extends RouteGenericInterface {
  Params: RunParams;
  Body: { instructions?: unknown };
}
interface ApproveRoute extends RouteGenericInterface {
  Params: RunParams;
  Body: { order?: unknown; release?: unknown };
}

export function registerOrderRoutes(app: FastifyInstance, host: DashboardHost): void {
  const scoped = scopedRouter(app, host);

  scoped.post<StartRoute>(`${P}/orders`, (source, req, reply) => {
    const b = req.body ?? {};
    const ids = Array.isArray(b.ticketIds)
      ? b.ticketIds.filter((x): x is string => typeof x === 'string')
      : [];
    if (ids.length < 2) return reply.code(400).send(errorBody('need_two_tickets'));
    const instructions = typeof b.instructions === 'string' ? b.instructions : undefined;
    return attempt(reply, 502, 'order_start_failed', async () => {
      const r = await source.startOrder(ids, instructions);
      return reply.code(r.started ? 200 : 409).send(r);
    });
  });

  scoped.get(`${P}/orders`, (source, _req, reply) =>
    attempt(reply, 502, 'orders_unavailable', async () =>
      reply.send({ orders: await source.listOrders() }),
    ),
  );

  scoped.get<RunRoute>(`${P}/orders/:runId`, (source, req, reply) =>
    attempt(reply, 502, 'order_unavailable', async () =>
      reply.send({ order: await source.getOrder(req.params.runId) }),
    ),
  );

  scoped.post<AnswerRoute>(`${P}/orders/:runId/answer`, (source, req, reply) => {
    const { askId, answers } = req.body ?? {};
    if (!askId || typeof answers !== 'object' || answers === null)
      return reply.code(400).send(errorBody('missing_answer'));
    return attempt(reply, 502, 'order_answer_failed', async () => {
      const r = await source.answerOrderQuestion(req.params.runId, askId, answers);
      return reply.code(r.ok ? 200 : 409).send(r);
    });
  });

  scoped.post<ReRunRoute>(`${P}/orders/:runId/rerun`, (source, req, reply) => {
    const raw = (req.body ?? {}).instructions;
    const instructions = typeof raw === 'string' ? raw : undefined;
    return attempt(reply, 502, 'order_rerun_failed', async () => {
      const r = await source.reRunOrder(req.params.runId, instructions);
      return reply.code(r.ok ? 200 : 409).send(r);
    });
  });

  scoped.post<ApproveRoute>(`${P}/orders/:runId/approve`, (source, req, reply) => {
    const body = req.body ?? {};
    const raw = body.order;
    const order = Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === 'string')
      : undefined;
    // `release` defaults to true (queue to the entry lane); false records the order in Backlog.
    const release = body.release === false ? false : true;
    return attempt(reply, 502, 'order_approve_failed', async () => {
      const r = await source.approveOrder(req.params.runId, order, release);
      return reply.code(r.approved ? 200 : 409).send(r);
    });
  });

  scoped.post<RunRoute>(`${P}/orders/:runId/cancel`, (source, req, reply) =>
    attempt(reply, 502, 'order_cancel_failed', async () =>
      reply.send(await source.cancelOrder(req.params.runId)),
    ),
  );

  /** Order-run live log (SSE) — `subscribeLogs` resolves order runs by their run id. */
  scoped.get<RunRoute>(`${P}/orders/:runId/logs`, (source, req, reply) => {
    sseStream(req, reply, (sse) => source.subscribeLogs(req.params.runId, (ev) => sse.data(ev)));
    return reply;
  });
}
