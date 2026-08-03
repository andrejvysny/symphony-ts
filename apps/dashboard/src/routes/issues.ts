/**
 * Per-project ticket writes + reads: creation (multipart), edits, state moves, deletion,
 * attachments, detail and comments. All scoped to `/api/v1/projects/:projectId/…`.
 */

import type {
  CreateTicketFile,
  CreateTicketInput,
  DashboardHost,
  IssueEditInput,
} from '@symphony/core';
import type { FastifyInstance, RouteGenericInterface } from 'fastify';
import { PROJECT_PREFIX as P, scopedRouter, type ProjectParams } from '../lib/project-scope.js';
import {
  attempt,
  errorBody,
  isComplexity,
  isEffort,
  ISSUE_TYPES,
  methodNotAllowed,
} from '../lib/validate.js';

type IssueParams = ProjectParams & { id: string };

interface IssueRoute extends RouteGenericInterface {
  Params: IssueParams;
}
interface MoveRoute extends RouteGenericInterface {
  Params: IssueParams;
  Body: { stateId?: string };
}
interface EditRoute extends RouteGenericInterface {
  Params: IssueParams;
  Body: IssueEditInput;
}
interface DetachRoute extends RouteGenericInterface {
  Params: IssueParams;
  Body: { url?: string };
}
interface CommentRoute extends RouteGenericInterface {
  Params: IssueParams;
  Body: { body?: string };
}

export function registerIssueRoutes(app: FastifyInstance, host: DashboardHost): void {
  const scoped = scopedRouter(app, host);

  // ---- creation (multipart: fields + optional attachments) ----

  scoped.post(`${P}/tickets`, async (source, req, reply) => {
    const fields: Record<string, string> = {};
    const files: NonNullable<CreateTicketInput['files']> = [];
    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          files.push({
            filename: part.filename,
            contentType: part.mimetype,
            data: await part.toBuffer(),
          });
        } else if (typeof part.value === 'string') {
          fields[part.fieldname] = part.value;
        }
      }
    } catch (e) {
      return reply.code(400).send(errorBody('bad_multipart', (e as Error).message));
    }
    if (!fields['title']) return reply.code(400).send(errorBody('missing_title'));
    const input: CreateTicketInput = { title: fields['title'], files };
    if (fields['description']) input.description = fields['description'];
    if (fields['stateId']) input.stateId = fields['stateId'];
    if (fields['model']) input.model = fields['model'];
    if (fields['effort'] !== undefined && fields['effort'] !== '') {
      if (!isEffort(fields['effort'])) return reply.code(400).send(errorBody('invalid_effort'));
      input.effort = fields['effort'];
    }
    if (fields['complexity'] !== undefined && fields['complexity'] !== '') {
      if (!isComplexity(fields['complexity']))
        return reply.code(400).send(errorBody('invalid_complexity'));
      input.complexity = fields['complexity'];
    }
    return attempt(reply, 502, 'create_failed', async () =>
      reply.code(201).send(await source.createTicket(input)),
    );
  });
  app.route({
    method: ['GET', 'PUT', 'PATCH', 'DELETE'],
    url: `${P}/tickets`,
    handler: methodNotAllowed,
  });

  // ---- edits ----

  scoped.patch<MoveRoute>(`${P}/issues/:id/state`, (source, req, reply) => {
    const stateId = req.body?.stateId;
    if (!stateId) return reply.code(400).send(errorBody('missing_stateId'));
    return attempt(reply, 502, 'move_failed', async () => {
      await source.moveIssue(req.params.id, stateId);
      return reply.code(200).send({ ok: true });
    });
  });

  scoped.patch<EditRoute>(`${P}/issues/:id`, (source, req, reply) => {
    const b = req.body ?? {};
    const edit: IssueEditInput = {};
    if (typeof b.title === 'string') edit.title = b.title;
    if (typeof b.description === 'string') edit.description = b.description;
    if (b.priority === null || typeof b.priority === 'number') edit.priority = b.priority;
    if (typeof b.type === 'string') {
      if (b.type !== '' && !ISSUE_TYPES.includes(b.type))
        return reply.code(400).send(errorBody('invalid_type'));
      edit.type = b.type;
    }
    if (Array.isArray(b.labels)) edit.labels = b.labels.filter((l) => typeof l === 'string');
    if (b.model === null || typeof b.model === 'string') edit.model = b.model;
    if (b.effort !== undefined) {
      if (b.effort !== null && !isEffort(b.effort))
        return reply.code(400).send(errorBody('invalid_effort'));
      edit.effort = b.effort;
    }
    if (b.complexity !== undefined) {
      if (b.complexity !== null && !isComplexity(b.complexity))
        return reply.code(400).send(errorBody('invalid_complexity'));
      edit.complexity = b.complexity;
    }
    if (Object.keys(edit).length === 0) return reply.code(400).send(errorBody('empty_edit'));
    return attempt(reply, 502, 'update_failed', async () => {
      await source.updateIssue(req.params.id, edit);
      return reply.code(200).send({ ok: true });
    });
  });

  scoped.delete<IssueRoute>(`${P}/issues/:id`, (source, req, reply) =>
    attempt(reply, 502, 'delete_failed', async () =>
      reply.code(200).send(await source.deleteIssue(req.params.id)),
    ),
  );

  // ---- attachments ----

  scoped.post<IssueRoute>(`${P}/issues/:id/attachments`, async (source, req, reply) => {
    let file: CreateTicketFile | null = null;
    try {
      for await (const part of req.parts()) {
        if (part.type === 'file' && !file) {
          file = {
            filename: part.filename,
            contentType: part.mimetype,
            data: await part.toBuffer(),
          };
        }
      }
    } catch (e) {
      return reply.code(400).send(errorBody('bad_multipart', (e as Error).message));
    }
    if (!file) return reply.code(400).send(errorBody('missing_file'));
    const upload = file;
    return attempt(reply, 502, 'attach_failed', async () =>
      reply.code(201).send(await source.addAttachment(req.params.id, upload)),
    );
  });

  scoped.delete<DetachRoute>(`${P}/issues/:id/attachments`, (source, req, reply) => {
    const url = req.body?.url;
    if (!url) return reply.code(400).send(errorBody('missing_url'));
    return attempt(reply, 502, 'detach_failed', async () =>
      reply.code(200).send(await source.removeAttachment(req.params.id, url)),
    );
  });

  // ---- reads / comments ----

  scoped.get<IssueRoute>(`${P}/issues/:id/detail`, (source, req, reply) =>
    attempt(reply, 503, 'detail_unavailable', async () => {
      const detail = await source.getIssueDetail(req.params.id);
      if (!detail) return reply.code(404).send(errorBody('issue_not_found'));
      return reply.send(detail);
    }),
  );

  scoped.post<CommentRoute>(`${P}/issues/:id/comments`, (source, req, reply) => {
    const body = req.body?.body;
    if (!body || !body.trim()) return reply.code(400).send(errorBody('missing_body'));
    return attempt(reply, 502, 'comment_failed', async () => {
      await source.addComment(req.params.id, body);
      return reply.code(201).send({ ok: true });
    });
  });
}
