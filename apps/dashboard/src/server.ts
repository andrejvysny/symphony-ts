import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type {
  CreateProjectInput,
  CreateTicketFile,
  CreateTicketInput,
  DashboardSource,
  IssueEditInput,
  PlanTextAnchor,
  SettingsPatch,
  UpdateProjectInput,
} from '@symphony/core';
import { DASHBOARD_HTML } from './html.js';

export type { DashboardSource } from '@symphony/core';

/** Built Preact client dir (dist/client), resolved relative to the built server (dist/index.js). */
const CLIENT_DIR = fileURLToPath(new URL('./client', import.meta.url));
const HAS_CLIENT = existsSync(`${CLIENT_DIR}/index.html`);

const OTHER_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
const REFRESH_MIN_INTERVAL_MS = 500;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const MAX_FILE_BYTES = 25 * 1024 * 1024;

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type Effort = (typeof EFFORTS)[number];
const isEffort = (v: unknown): v is Effort =>
  typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);

const COMPLEXITIES = ['simple', 'standard', 'complex'] as const;
type Complexity = (typeof COMPLEXITIES)[number];
const isComplexity = (v: unknown): v is Complexity =>
  typeof v === 'string' && (COMPLEXITIES as readonly string[]).includes(v);

// Allowed ticket types (kept in sync with the client's ISSUE_TYPES). '' clears the type.
const ISSUE_TYPES: readonly string[] = ['bug', 'feature', 'task', 'enhancement', 'chore', 'docs'];

type DevServerPatch = { start: string; stop?: string; url?: string };
/**
 * Normalize an untrusted `dev_server` body field. `null` → clear (only meaningful on update);
 * an object with a string `start` → the config (the source validates the rest); anything else →
 * `undefined` (field absent/invalid, leave the project's dev_server untouched).
 */
function parseDevServer(v: unknown): DevServerPatch | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o['start'] !== 'string') return undefined;
  return {
    start: o['start'],
    ...(typeof o['stop'] === 'string' ? { stop: o['stop'] } : {}),
    ...(typeof o['url'] === 'string' ? { url: o['url'] } : {}),
  };
}

const UPLOAD_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json',
};

export function createDashboardServer(source: DashboardSource): FastifyInstance {
  const app = Fastify({ logger: false });
  void app.register(multipart, { limits: { fileSize: MAX_FILE_BYTES, files: 10 } });

  const methodNotAllowed = (
    _req: unknown,
    reply: { code: (n: number) => { send: (b: unknown) => void } },
  ) => reply.code(405).send({ error: { code: 'method_not_allowed' } });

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

  // ---- read ----
  app.get('/api/v1/state', async () => source.snapshot());
  app.route({ method: [...OTHER_METHODS], url: '/api/v1/state', handler: methodNotAllowed });

  app.get('/api/v1/meta', async () => source.runtimeInfo());
  app.route({ method: [...OTHER_METHODS], url: '/api/v1/meta', handler: methodNotAllowed });

  app.get('/api/v1/capabilities', async () => source.capabilities());
  app.route({
    method: [...OTHER_METHODS],
    url: '/api/v1/capabilities',
    handler: methodNotAllowed,
  });

  app.get('/api/v1/projects', async (_req, reply) => {
    try {
      return await source.listProjects();
    } catch (e) {
      return reply
        .code(503)
        .send({ error: { code: 'projects_unavailable', message: (e as Error).message } });
    }
  });

  app.get('/api/v1/settings', async (_req, reply) => {
    try {
      return source.getSettings();
    } catch (e) {
      return reply
        .code(503)
        .send({ error: { code: 'settings_unavailable', message: (e as Error).message } });
    }
  });

  app.get('/api/v1/board', async (_req, reply) => {
    try {
      return await source.getBoard();
    } catch (e) {
      return reply
        .code(503)
        .send({ error: { code: 'board_unavailable', message: (e as Error).message } });
    }
  });

  app.get('/api/v1/states', async (_req, reply) => {
    try {
      return await source.listStates();
    } catch (e) {
      return reply
        .code(503)
        .send({ error: { code: 'states_unavailable', message: (e as Error).message } });
    }
  });

  app.get('/api/v1/labels', async (_req, reply) => {
    try {
      return await source.listLabels();
    } catch (e) {
      return reply
        .code(503)
        .send({ error: { code: 'labels_unavailable', message: (e as Error).message } });
    }
  });

  app.get('/api/v1/sessions', async () => ({ sessions: source.listSessions() }));

  app.get('/api/v1/usage-limits', async (_req, reply) => {
    try {
      return await source.getUsageLimits();
    } catch (e) {
      return reply
        .code(503)
        .send({ error: { code: 'usage_limits_unavailable', message: (e as Error).message } });
    }
  });
  app.route({
    method: [...OTHER_METHODS],
    url: '/api/v1/usage-limits',
    handler: methodNotAllowed,
  });

  // ---- writes ----
  app.post<{ Body: CreateProjectInput }>('/api/v1/projects', async (req, reply) => {
    const b = req.body ?? ({} as CreateProjectInput);
    if (!b.name || !b.identifier || !b.repo) {
      return reply.code(400).send({ error: { code: 'missing_fields' } });
    }
    const dev = parseDevServer(b.dev_server);
    try {
      const created = await source.createProject({
        name: b.name,
        identifier: b.identifier,
        repo: b.repo,
        ...(typeof b.config_dir === 'string' && b.config_dir.trim()
          ? { config_dir: b.config_dir.trim() }
          : {}),
        ...(b.env && typeof b.env === 'object' ? { env: b.env } : {}),
        ...(dev ? { dev_server: dev } : {}),
      });
      return reply.code(201).send(created);
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'create_project_failed', message: (e as Error).message } });
    }
  });
  app.route({
    method: ['PUT', 'PATCH', 'DELETE'],
    url: '/api/v1/projects',
    handler: methodNotAllowed,
  });

  app.post<{ Body: { projectId?: string } }>('/api/v1/projects/switch', async (req, reply) => {
    const projectId = req.body?.projectId;
    if (!projectId) return reply.code(400).send({ error: { code: 'missing_projectId' } });
    try {
      return reply.code(200).send(await source.switchProject(projectId));
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'switch_failed', message: (e as Error).message } });
    }
  });

  app.post('/api/v1/projects/close', async (_req, reply) => {
    try {
      return reply.code(200).send(await source.closeProject());
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'close_project_failed', message: (e as Error).message } });
    }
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
      if (Object.keys(input).length === 0) {
        return reply.code(400).send({ error: { code: 'empty_patch' } });
      }
      try {
        return reply.code(200).send(await source.updateProject(req.params.projectId, input));
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'update_project_failed', message: (e as Error).message } });
      }
    },
  );

  app.delete<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId',
    async (req, reply) => {
      try {
        return reply.code(200).send(await source.removeProject(req.params.projectId));
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'remove_project_failed', message: (e as Error).message } });
      }
    },
  );

  app.patch<{ Body: SettingsPatch }>('/api/v1/settings', async (req, reply) => {
    const patch = req.body ?? {};
    if (!patch.agent && !patch.polling && !patch.workspace) {
      return reply.code(400).send({ error: { code: 'empty_patch' } });
    }
    try {
      await source.updateSettings(patch);
      return reply.code(200).send({ ok: true });
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'settings_update_failed', message: (e as Error).message } });
    }
  });
  app.route({
    method: ['PUT', 'DELETE'],
    url: '/api/v1/settings',
    handler: methodNotAllowed,
  });

  app.post('/api/v1/tickets', async (req, reply) => {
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
      return reply
        .code(400)
        .send({ error: { code: 'bad_multipart', message: (e as Error).message } });
    }
    if (!fields['title']) return reply.code(400).send({ error: { code: 'missing_title' } });
    const input: CreateTicketInput = { title: fields['title'], files };
    if (fields['description']) input.description = fields['description'];
    if (fields['stateId']) input.stateId = fields['stateId'];
    if (fields['model']) input.model = fields['model'];
    if (fields['effort'] !== undefined && fields['effort'] !== '') {
      if (!isEffort(fields['effort']))
        return reply.code(400).send({ error: { code: 'invalid_effort' } });
      input.effort = fields['effort'];
    }
    if (fields['complexity'] !== undefined && fields['complexity'] !== '') {
      if (!isComplexity(fields['complexity']))
        return reply.code(400).send({ error: { code: 'invalid_complexity' } });
      input.complexity = fields['complexity'];
    }
    try {
      const created = await source.createTicket(input);
      return reply.code(201).send(created);
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'create_failed', message: (e as Error).message } });
    }
  });
  app.route({
    method: ['GET', 'PUT', 'PATCH', 'DELETE'],
    url: '/api/v1/tickets',
    handler: methodNotAllowed,
  });

  app.patch<{ Params: { id: string }; Body: { stateId?: string } }>(
    '/api/v1/issues/:id/state',
    async (req, reply) => {
      const stateId = req.body?.stateId;
      if (!stateId) return reply.code(400).send({ error: { code: 'missing_stateId' } });
      try {
        await source.moveIssue(req.params.id, stateId);
        return reply.code(200).send({ ok: true });
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'move_failed', message: (e as Error).message } });
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: IssueEditInput }>(
    '/api/v1/issues/:id',
    async (req, reply) => {
      const b = req.body ?? {};
      const edit: IssueEditInput = {};
      if (typeof b.title === 'string') edit.title = b.title;
      if (typeof b.description === 'string') edit.description = b.description;
      if (b.priority === null || typeof b.priority === 'number') edit.priority = b.priority;
      if (typeof b.type === 'string') {
        if (b.type !== '' && !ISSUE_TYPES.includes(b.type))
          return reply.code(400).send({ error: { code: 'invalid_type' } });
        edit.type = b.type;
      }
      if (Array.isArray(b.labels)) edit.labels = b.labels.filter((l) => typeof l === 'string');
      if (b.model === null || typeof b.model === 'string') edit.model = b.model;
      if (b.effort !== undefined) {
        if (b.effort !== null && !isEffort(b.effort))
          return reply.code(400).send({ error: { code: 'invalid_effort' } });
        edit.effort = b.effort;
      }
      if (b.complexity !== undefined) {
        if (b.complexity !== null && !isComplexity(b.complexity))
          return reply.code(400).send({ error: { code: 'invalid_complexity' } });
        edit.complexity = b.complexity;
      }
      if (Object.keys(edit).length === 0) {
        return reply.code(400).send({ error: { code: 'empty_edit' } });
      }
      try {
        await source.updateIssue(req.params.id, edit);
        return reply.code(200).send({ ok: true });
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'update_failed', message: (e as Error).message } });
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/v1/issues/:id', async (req, reply) => {
    try {
      return reply.code(200).send(await source.deleteIssue(req.params.id));
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'delete_failed', message: (e as Error).message } });
    }
  });

  // Attach an uploaded file to an existing issue (multipart, single file).
  app.post<{ Params: { id: string } }>('/api/v1/issues/:id/attachments', async (req, reply) => {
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
      return reply
        .code(400)
        .send({ error: { code: 'bad_multipart', message: (e as Error).message } });
    }
    if (!file) return reply.code(400).send({ error: { code: 'missing_file' } });
    try {
      return reply.code(201).send(await source.addAttachment(req.params.id, file));
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'attach_failed', message: (e as Error).message } });
    }
  });

  app.delete<{ Params: { id: string }; Body: { url?: string } }>(
    '/api/v1/issues/:id/attachments',
    async (req, reply) => {
      const url = req.body?.url;
      if (!url) return reply.code(400).send({ error: { code: 'missing_url' } });
      try {
        return reply.code(200).send(await source.removeAttachment(req.params.id, url));
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'detach_failed', message: (e as Error).message } });
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/issues/:id/detail', async (req, reply) => {
    try {
      const detail = await source.getIssueDetail(req.params.id);
      if (!detail) return reply.code(404).send({ error: { code: 'issue_not_found' } });
      return reply.send(detail);
    } catch (e) {
      return reply
        .code(503)
        .send({ error: { code: 'detail_unavailable', message: (e as Error).message } });
    }
  });

  app.post<{ Params: { id: string }; Body: { body?: string } }>(
    '/api/v1/issues/:id/comments',
    async (req, reply) => {
      const body = req.body?.body;
      if (!body || !body.trim()) return reply.code(400).send({ error: { code: 'missing_body' } });
      try {
        await source.addComment(req.params.id, body);
        return reply.code(201).send({ ok: true });
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'comment_failed', message: (e as Error).message } });
      }
    },
  );

  // ---- plan mode (read-only "Plan" track on Backlog tickets) ----

  app.get<{ Params: { id: string } }>('/api/v1/issues/:id/plan', async (req, reply) => {
    try {
      return reply.send({ plan: await source.getPlan(req.params.id) });
    } catch (e) {
      return reply
        .code(503)
        .send({ error: { code: 'plan_unavailable', message: (e as Error).message } });
    }
  });

  app.post<{ Params: { id: string }; Body: { instructions?: string } }>(
    '/api/v1/issues/:id/plan',
    async (req, reply) => {
      try {
        const raw = typeof req.body?.instructions === 'string' ? req.body.instructions.trim() : '';
        const r = await source.startPlan(req.params.id, raw.length > 0 ? raw : undefined);
        return reply.code(r.started ? 200 : 409).send(r);
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'plan_start_failed', message: (e as Error).message } });
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: { askId?: string; answers?: Record<string, string | string[]> };
  }>('/api/v1/issues/:id/plan/answer', async (req, reply) => {
    const askId = req.body?.askId;
    const answers = req.body?.answers;
    if (!askId || typeof answers !== 'object' || answers === null)
      return reply.code(400).send({ error: { code: 'missing_answer' } });
    try {
      const r = await source.answerPlanQuestion(req.params.id, askId, answers);
      return reply.code(r.ok ? 200 : 409).send(r);
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'plan_answer_failed', message: (e as Error).message } });
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/issues/:id/plan/revise', async (req, reply) => {
    try {
      const r = await source.revisePlan(req.params.id);
      return reply.code(r.ok ? 200 : 409).send(r);
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'plan_revise_failed', message: (e as Error).message } });
    }
  });

  app.put<{ Params: { id: string }; Body: { markdown?: string } }>(
    '/api/v1/issues/:id/plan/markdown',
    async (req, reply) => {
      const markdown = req.body?.markdown;
      if (typeof markdown !== 'string')
        return reply.code(400).send({ error: { code: 'missing_markdown' } });
      try {
        const r = await source.editPlan(req.params.id, markdown);
        return reply.code(r.ok ? 200 : 409).send(r);
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'plan_edit_failed', message: (e as Error).message } });
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: { anchor?: PlanTextAnchor; body?: string };
  }>('/api/v1/issues/:id/plan/comments', async (req, reply) => {
    const anchor = req.body?.anchor;
    const body = req.body?.body;
    if (!anchor || typeof anchor.exact !== 'string' || !body || !body.trim())
      return reply.code(400).send({ error: { code: 'invalid_comment' } });
    try {
      return reply.code(201).send(await source.addPlanComment(req.params.id, anchor, body));
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'plan_comment_failed', message: (e as Error).message } });
    }
  });

  app.patch<{ Params: { id: string; commentId: string }; Body: { resolved?: boolean } }>(
    '/api/v1/issues/:id/plan/comments/:commentId',
    async (req, reply) => {
      const resolved = req.body?.resolved;
      if (typeof resolved !== 'boolean')
        return reply.code(400).send({ error: { code: 'missing_resolved' } });
      try {
        return reply.send(
          await source.resolvePlanComment(req.params.id, req.params.commentId, resolved),
        );
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'plan_resolve_failed', message: (e as Error).message } });
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/issues/:id/plan/approve', async (req, reply) => {
    try {
      const r = await source.approvePlan(req.params.id);
      return reply.code(r.approved ? 200 : 409).send(r);
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'plan_approve_failed', message: (e as Error).message } });
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/issues/:id/plan/cancel', async (req, reply) => {
    try {
      return reply.send(await source.cancelPlan(req.params.id));
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'plan_cancel_failed', message: (e as Error).message } });
    }
  });

  // ---- sequence (order) mode: LLM-ordered SUBSET of Backlog tickets ----

  app.post<{ Body: { ticketIds?: unknown; instructions?: unknown } }>(
    '/api/v1/orders',
    async (req, reply) => {
      const b = (req.body ?? {}) as { ticketIds?: unknown; instructions?: unknown };
      const ids = Array.isArray(b.ticketIds)
        ? b.ticketIds.filter((x): x is string => typeof x === 'string')
        : [];
      if (ids.length < 2) return reply.code(400).send({ error: { code: 'need_two_tickets' } });
      const instructions = typeof b.instructions === 'string' ? b.instructions : undefined;
      try {
        const r = await source.startOrder(ids, instructions);
        return reply.code(r.started ? 200 : 409).send(r);
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'order_start_failed', message: (e as Error).message } });
      }
    },
  );

  app.get('/api/v1/orders', async (_req, reply) => {
    try {
      return reply.send({ orders: await source.listOrders() });
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'orders_unavailable', message: (e as Error).message } });
    }
  });

  app.get<{ Params: { runId: string } }>('/api/v1/orders/:runId', async (req, reply) => {
    try {
      return reply.send({ order: await source.getOrder(req.params.runId) });
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'order_unavailable', message: (e as Error).message } });
    }
  });

  app.post<{
    Params: { runId: string };
    Body: { askId?: string; answers?: Record<string, string | string[]> };
  }>('/api/v1/orders/:runId/answer', async (req, reply) => {
    const { askId, answers } = req.body ?? {};
    if (!askId || typeof answers !== 'object' || answers === null)
      return reply.code(400).send({ error: { code: 'missing_answer' } });
    try {
      const r = await source.answerOrderQuestion(req.params.runId, askId, answers);
      return reply.code(r.ok ? 200 : 409).send(r);
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'order_answer_failed', message: (e as Error).message } });
    }
  });

  app.post<{ Params: { runId: string }; Body: { instructions?: unknown } }>(
    '/api/v1/orders/:runId/rerun',
    async (req, reply) => {
      const instructions =
        typeof (req.body ?? {}).instructions === 'string'
          ? (req.body as { instructions: string }).instructions
          : undefined;
      try {
        const r = await source.reRunOrder(req.params.runId, instructions);
        return reply.code(r.ok ? 200 : 409).send(r);
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'order_rerun_failed', message: (e as Error).message } });
      }
    },
  );

  app.post<{ Params: { runId: string }; Body: { order?: unknown; release?: unknown } }>(
    '/api/v1/orders/:runId/approve',
    async (req, reply) => {
      const body = req.body ?? {};
      const raw = body.order;
      const order = Array.isArray(raw)
        ? raw.filter((x): x is string => typeof x === 'string')
        : undefined;
      // `release` defaults to true (queue to the entry lane); false records the order in Backlog.
      const release = body.release === false ? false : true;
      try {
        const r = await source.approveOrder(req.params.runId, order, release);
        return reply.code(r.approved ? 200 : 409).send(r);
      } catch (e) {
        return reply
          .code(502)
          .send({ error: { code: 'order_approve_failed', message: (e as Error).message } });
      }
    },
  );

  app.post<{ Params: { runId: string } }>('/api/v1/orders/:runId/cancel', async (req, reply) => {
    try {
      return reply.send(await source.cancelOrder(req.params.runId));
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'order_cancel_failed', message: (e as Error).message } });
    }
  });

  // Order-run live log (SSE) — keyed by runId (subscribeLogs resolves order runs by their run id).
  app.get<{ Params: { runId: string } }>('/api/v1/orders/:runId/logs', (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    reply.raw.write('event: open\ndata: {}\n\n');
    const unsubscribe = source.subscribeLogs(req.params.runId, (ev) => {
      reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
    });
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 20_000);
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(ping);
      unsubscribe();
    };
    req.raw.on('close', cleanup);
  });

  app.post<{ Params: { issueId: string } }>('/api/v1/sessions/:issueId/terminate', async (req) =>
    source.terminate(req.params.issueId),
  );
  app.post('/api/v1/sessions/terminate-all', async () => source.terminateAll());
  app.post<{ Params: { issueId: string } }>('/api/v1/sessions/:issueId/unblock', async (req) =>
    source.unblock(req.params.issueId),
  );

  // ---- dev server ----
  app.get('/api/v1/dev-server', async () => source.devServerStatus());
  app.route({ method: [...OTHER_METHODS], url: '/api/v1/dev-server', handler: methodNotAllowed });
  app.post('/api/v1/dev-server/start', async (_req, reply) => {
    try {
      return reply.code(200).send(await source.startDevServer());
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'dev_server_start_failed', message: (e as Error).message } });
    }
  });
  app.post('/api/v1/dev-server/stop', async (_req, reply) => {
    try {
      return reply.code(200).send(await source.stopDevServer());
    } catch (e) {
      return reply
        .code(502)
        .send({ error: { code: 'dev_server_stop_failed', message: (e as Error).message } });
    }
  });

  // ---- live logs (SSE) ----
  app.get<{ Params: { issueId: string } }>('/api/v1/sessions/:issueId/logs', (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    reply.raw.write('event: open\ndata: {}\n\n');
    const unsubscribe = source.subscribeLogs(req.params.issueId, (ev) => {
      reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
    });
    // Heartbeat so idle proxies don't drop a long, quiet log tail (parity with the board stream).
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 20_000);
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(ping);
      unsubscribe();
    };
    req.raw.on('close', cleanup);
  });

  // ---- live board/state changes (SSE) ----
  // A single global stream: pushes a lightweight `board_changed` tick after every settled orchestrator
  // mutation so the client refetches board/state/sessions live (no poll lag).
  app.get('/api/v1/events', (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    reply.raw.write('event: open\ndata: {}\n\n');
    const unsubscribe = source.subscribeBoard(() => {
      reply.raw.write('data: {"type":"board_changed"}\n\n');
    });
    // Heartbeat so idle proxies don't drop the stream.
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 20_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  // ---- refresh (rate-limited) ----
  let lastRefreshAt = 0;
  app.post('/api/v1/refresh', async (_req, reply) => {
    const now = Date.now();
    if (now - lastRefreshAt < REFRESH_MIN_INTERVAL_MS) {
      return reply.code(429).send({ error: { code: 'rate_limited' } });
    }
    lastRefreshAt = now;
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
    url: '/api/v1/refresh',
    handler: methodNotAllowed,
  });

  // ---- attachment files (local upload store) ----
  app.get<{ Params: { projectKey: string; '*': string } }>(
    '/api/v1/uploads/:projectKey/*',
    async (req, reply) => {
      const abs = source.resolveUpload(req.params.projectKey, req.params['*']);
      if (!abs || !existsSync(abs))
        return reply.code(404).send({ error: { code: 'upload_not_found' } });
      const type =
        UPLOAD_CONTENT_TYPES[path.extname(abs).toLowerCase()] ?? 'application/octet-stream';
      return reply.type(type).send(createReadStream(abs));
    },
  );

  // ---- issue detail (param route LAST; static routes above take precedence) ----
  app.get<{ Params: { identifier: string } }>('/api/v1/:identifier', async (req, reply) => {
    const found = source.findIssue(req.params.identifier);
    if (!found) return reply.code(404).send({ error: { code: 'issue_not_found' } });
    return reply.send(found);
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'not_found' } }));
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
  source: DashboardSource,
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
