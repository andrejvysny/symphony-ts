/**
 * The dashboard's HTTP client, split along the v2 API seam:
 *
 *   - {@link hostApi}     — host-wide endpoints (`/api/v1/…`): system identity, capabilities,
 *                           activity, the project registry + open/close lifecycle, settings,
 *                           usage limits, the global kill switch and the SSE stream.
 *   - {@link projectApi}  — a factory producing a client bound to ONE project, hitting
 *                           `/api/v1/projects/:projectId/…`. Components reach it through
 *                           `useProjectApi()` (see `api-context.tsx`) so switching the selected
 *                           project re-points every scoped call without prop drilling.
 *
 * Errors surface as {@link ApiError} so callers can branch on the machine-readable `code`
 * (e.g. 409 `project_not_open` vs 404 `project_not_found`) instead of string-matching.
 */

export * from './api-types.js';

import type {
  ActivityDTO,
  BoardData,
  BoardStateDTO,
  ClaudeUsageLimits,
  CreateProjectInput,
  DevServerStatus,
  HostCapabilities,
  IssueDetailDTO,
  IssueEdit,
  LabelInfo,
  FactoryAction,
  FactoryDetailDTO,
  FactoryResultDTO,
  FactoryRunDTO,
  OrderDTO,
  PipelineOverview,
  PlanDTO,
  PlanTextAnchor,
  ProjectCapabilities,
  ProjectDTO,
  ProjectsDTO,
  RuntimeInfo,
  SessionInfo,
  SettingsDTO,
  SettingsPatch,
  StateSnapshot,
  SystemInfo,
  UpdateProjectInput,
} from './api-types.js';

/** An HTTP failure carrying the server's machine-readable error code (`{error:{code,…}}`). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function fail(res: Response): Promise<never> {
  let code: string | undefined;
  let detail = res.statusText;
  try {
    const body = (await res.json()) as { error?: { message?: string; code?: string } };
    code = body.error?.code;
    detail = body.error?.message ?? body.error?.code ?? detail;
  } catch {
    /* non-JSON body — keep the status text */
  }
  throw new ApiError(res.status, code, `${res.status}: ${detail}`);
}

/**
 * Read a plan/order-action result: the server returns the result object with 200 on success and 409
 * when the action is rejected (with a `reason`), so the caller can surface the reason inline rather
 * than treating a rejection as a thrown error. Any other status throws.
 */
async function planResult<T>(res: Response): Promise<T> {
  if (res.status === 200 || res.status === 409) return (await res.json()) as T;
  return fail(res);
}

async function jsonOrThrow<T>(res: Response): Promise<T> {
  if (!res.ok) return fail(res);
  return (await res.json()) as T;
}

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

const getJson = <T>(url: string): Promise<T> => fetch(url).then((r) => jsonOrThrow<T>(r));

const send = (url: string, method: string, body?: unknown): Promise<Response> =>
  fetch(url, {
    method,
    ...(body !== undefined ? { headers: JSON_HEADERS, body: JSON.stringify(body) } : {}),
  });

// =====================================================================================
// host-wide
// =====================================================================================

export const hostApi = {
  system: () => getJson<SystemInfo>('/api/v1/system'),
  capabilities: () => getJson<HostCapabilities>('/api/v1/capabilities'),
  activity: () => getJson<ActivityDTO>('/api/v1/activity'),

  // ---- project registry + lifecycle ----
  projects: () => getJson<ProjectsDTO>('/api/v1/projects'),
  createProject: (input: CreateProjectInput) =>
    send('/api/v1/projects', 'POST', input).then((r) => jsonOrThrow<ProjectDTO>(r)),
  updateProject: (projectId: string, patch: UpdateProjectInput) =>
    send(`/api/v1/projects/${encodeURIComponent(projectId)}`, 'PATCH', patch).then((r) =>
      jsonOrThrow<ProjectDTO>(r),
    ),
  removeProject: (projectId: string) =>
    send(`/api/v1/projects/${encodeURIComponent(projectId)}`, 'DELETE').then((r) =>
      jsonOrThrow<{ removed: boolean }>(r),
    ),
  openProject: (projectId: string) =>
    send(`/api/v1/projects/${encodeURIComponent(projectId)}/open`, 'POST').then((r) =>
      jsonOrThrow<{ opened: boolean }>(r),
    ),
  /** Stop a project's agents and drop its runtime. `graceful` (default) lets in-flight runs settle. */
  closeProject: (projectId: string, opts?: { mode?: 'graceful' | 'abort' }) =>
    send(
      `/api/v1/projects/${encodeURIComponent(projectId)}/close`,
      'POST',
      opts?.mode ? { mode: opts.mode } : {},
    ).then((r) => jsonOrThrow<{ closed: boolean }>(r)),

  // ---- settings ----
  settings: () => getJson<SettingsDTO>('/api/v1/settings'),
  updateSettings: (patch: SettingsPatch) =>
    send('/api/v1/settings', 'PATCH', patch).then((r) => jsonOrThrow<{ ok: boolean }>(r)),

  /** Claude subscription limits; `projectId` picks whose ACCOUNT to read (omit = global default). */
  usageLimits: (projectId?: string) =>
    getJson<ClaudeUsageLimits>(
      projectId
        ? `/api/v1/usage-limits?project=${encodeURIComponent(projectId)}`
        : '/api/v1/usage-limits',
    ),

  /** Kill switch across EVERY open project. */
  terminateAllGlobal: () =>
    send('/api/v1/sessions/terminate-all', 'POST').then((r) =>
      jsonOrThrow<{ terminated: number; per_project: Record<string, number> }>(r),
    ),

  /** The host-wide SSE v2 stream (`hello` + board/project/settings/dev-server events). */
  eventStream: () => new EventSource('/api/v1/events'),
};

// =====================================================================================
// per-project
// =====================================================================================

/** Settings to change; `null` removes one (back to its default). */
export interface PipelinePatch {
  board_tickets?: boolean;
  auto_accept?: boolean;
  check_command?: string | null;
  max_rework_rounds?: number;
  max_ticket_cost_usd?: number | null;
  post_merge_check?: boolean;
  deploy_command?: string | null;
  smoke_command?: string | null;
  rollback_command?: string | null;
  preview?: { start: string; url?: string } | null;
  agents?: Record<
    string,
    {
      enabled?: boolean;
      model?: string | null;
      effort?: string | null;
      instructions?: string | null;
      name?: string;
      runs_code?: boolean;
    } | null
  >;
}

export interface ProjectApi {
  readonly projectId: string;
  // run state
  board(): Promise<BoardData>;
  state(): Promise<StateSnapshot>;
  meta(): Promise<RuntimeInfo>;
  capabilities(): Promise<ProjectCapabilities>;
  states(): Promise<BoardStateDTO[]>;
  labels(): Promise<LabelInfo[]>;
  sessions(): Promise<{ sessions: SessionInfo[] }>;
  refresh(): Promise<boolean>;
  // tickets
  createTicket(form: FormData): Promise<{ id: string; identifier: string }>;
  moveIssue(issueId: string, stateId: string): Promise<{ ok: boolean }>;
  updateIssue(id: string, edit: IssueEdit): Promise<{ ok: boolean }>;
  issueDetail(id: string): Promise<IssueDetailDTO>;
  addComment(id: string, body: string): Promise<{ ok: boolean }>;
  deleteIssue(id: string): Promise<{ deleted: boolean }>;
  addAttachment(id: string, form: FormData): Promise<{ url: string; title: string }>;
  removeAttachment(id: string, url: string): Promise<{ removed: boolean }>;
  // sessions
  terminate(issueId: string): Promise<{ terminated: boolean }>;
  unblock(issueId: string): Promise<{ unblocked: boolean }>;
  terminateAll(): Promise<{ terminated: number }>;
  logStream(issueId: string): EventSource;
  // plan mode
  getPlan(id: string): Promise<PlanDTO | null>;
  startPlan(id: string, instructions?: string): Promise<{ started: boolean; reason?: string }>;
  answerPlanQuestion(
    id: string,
    askId: string,
    answers: Record<string, string | string[]>,
  ): Promise<{ ok: boolean; reason?: string }>;
  revisePlan(id: string): Promise<{ ok: boolean; reason?: string }>;
  editPlan(id: string, markdown: string): Promise<{ ok: boolean; reason?: string }>;
  addPlanComment(id: string, anchor: PlanTextAnchor, body: string): Promise<{ id: string }>;
  resolvePlanComment(id: string, commentId: string, resolved: boolean): Promise<{ ok: boolean }>;
  approvePlan(id: string): Promise<{ approved: boolean; reason?: string }>;
  cancelPlan(id: string): Promise<{ cancelled: boolean }>;
  // sequence (order) mode
  startOrder(
    ticketIds: string[],
    instructions?: string,
  ): Promise<{ started: boolean; runId?: string; reason?: string }>;
  listOrders(): Promise<OrderDTO[]>;
  getOrder(runId: string): Promise<OrderDTO | null>;
  answerOrderQuestion(
    runId: string,
    askId: string,
    answers: Record<string, string | string[]>,
  ): Promise<{ ok: boolean; reason?: string }>;
  reRunOrder(runId: string, instructions?: string): Promise<{ ok: boolean; reason?: string }>;
  approveOrder(
    runId: string,
    order?: string[],
    release?: boolean,
  ): Promise<{
    approved: boolean;
    reason?: string;
    applied?: number;
    skipped?: string[];
    released?: boolean;
  }>;
  cancelOrder(runId: string): Promise<{ cancelled: boolean }>;
  orderLogStream(runId: string): EventSource;
  // factory
  listFactories(): Promise<FactoryRunDTO[]>;
  getFactory(runId: string): Promise<FactoryDetailDTO>;
  startFactory(input: {
    spec: string;
    spec_name: string;
    auto_approve: boolean;
  }): Promise<FactoryResultDTO>;
  factoryAction(runId: string, action: FactoryAction): Promise<FactoryResultDTO>;
  // pipeline
  pipeline(): Promise<PipelineOverview>;
  /** JSON merge patch of the project's pipeline settings; resolves to the new overview. */
  updatePipeline(patch: PipelinePatch): Promise<PipelineOverview>;
  startPreview(id: string): Promise<{ ok: true; url: string } | { ok: false; error: string }>;
  stopPreview(id: string): Promise<{ stopped: boolean }>;
  // dev server
  devServerStatus(): Promise<DevServerStatus>;
  startDevServer(): Promise<{ started: boolean; reason?: string }>;
  stopDevServer(): Promise<{ stopped: boolean }>;
}

/** Build a client bound to one project. Cheap — memoize per `projectId` at the call site. */
export function projectApi(projectId: string): ProjectApi {
  const base = `/api/v1/projects/${encodeURIComponent(projectId)}`;
  const issue = (id: string) => `${base}/issues/${encodeURIComponent(id)}`;
  const order = (runId: string) => `${base}/orders/${encodeURIComponent(runId)}`;
  const session = (issueId: string) => `${base}/sessions/${encodeURIComponent(issueId)}`;

  return {
    projectId,

    // ---- run state ----
    board: () => getJson<BoardData>(`${base}/board`),
    state: () => getJson<StateSnapshot>(`${base}/state`),
    meta: () => getJson<RuntimeInfo>(`${base}/meta`),
    capabilities: () => getJson<ProjectCapabilities>(`${base}/capabilities`),
    states: () => getJson<BoardStateDTO[]>(`${base}/states`),
    labels: () => getJson<LabelInfo[]>(`${base}/labels`),
    sessions: () => getJson<{ sessions: SessionInfo[] }>(`${base}/sessions`),
    /** Poke the orchestrator to poll + dispatch immediately (rate-limited server-side). */
    refresh: () => fetch(`${base}/refresh`, { method: 'POST' }).then((r) => r.ok),

    // ---- tickets ----
    createTicket: (form: FormData) =>
      fetch(`${base}/tickets`, { method: 'POST', body: form }).then((r) =>
        jsonOrThrow<{ id: string; identifier: string }>(r),
      ),
    moveIssue: (issueId, stateId) =>
      send(`${issue(issueId)}/state`, 'PATCH', { stateId }).then((r) =>
        jsonOrThrow<{ ok: boolean }>(r),
      ),
    updateIssue: (id, edit) =>
      send(issue(id), 'PATCH', edit).then((r) => jsonOrThrow<{ ok: boolean }>(r)),
    issueDetail: (id) => getJson<IssueDetailDTO>(`${issue(id)}/detail`),
    addComment: (id, body) =>
      send(`${issue(id)}/comments`, 'POST', { body }).then((r) => jsonOrThrow<{ ok: boolean }>(r)),
    deleteIssue: (id) =>
      send(issue(id), 'DELETE').then((r) => jsonOrThrow<{ deleted: boolean }>(r)),
    addAttachment: (id, form) =>
      fetch(`${issue(id)}/attachments`, { method: 'POST', body: form }).then((r) =>
        jsonOrThrow<{ url: string; title: string }>(r),
      ),
    removeAttachment: (id, url) =>
      send(`${issue(id)}/attachments`, 'DELETE', { url }).then((r) =>
        jsonOrThrow<{ removed: boolean }>(r),
      ),

    // ---- sessions ----
    terminate: (issueId) =>
      send(`${session(issueId)}/terminate`, 'POST').then((r) =>
        jsonOrThrow<{ terminated: boolean }>(r),
      ),
    unblock: (issueId) =>
      send(`${session(issueId)}/unblock`, 'POST').then((r) =>
        jsonOrThrow<{ unblocked: boolean }>(r),
      ),
    terminateAll: () =>
      send(`${base}/sessions/terminate-all`, 'POST').then((r) =>
        jsonOrThrow<{ terminated: number }>(r),
      ),
    logStream: (issueId) => new EventSource(`${session(issueId)}/logs`),

    // ---- plan mode ----
    getPlan: (id) => getJson<{ plan: PlanDTO | null }>(`${issue(id)}/plan`).then((x) => x.plan),
    startPlan: (id, instructions) =>
      send(
        `${issue(id)}/plan`,
        'POST',
        instructions && instructions.trim() ? { instructions: instructions.trim() } : undefined,
      ).then((r) => planResult<{ started: boolean; reason?: string }>(r)),
    answerPlanQuestion: (id, askId, answers) =>
      send(`${issue(id)}/plan/answer`, 'POST', { askId, answers }).then((r) =>
        planResult<{ ok: boolean; reason?: string }>(r),
      ),
    revisePlan: (id) =>
      send(`${issue(id)}/plan/revise`, 'POST').then((r) =>
        planResult<{ ok: boolean; reason?: string }>(r),
      ),
    editPlan: (id, markdown) =>
      send(`${issue(id)}/plan/markdown`, 'PUT', { markdown }).then((r) =>
        planResult<{ ok: boolean; reason?: string }>(r),
      ),
    addPlanComment: (id, anchor, body) =>
      send(`${issue(id)}/plan/comments`, 'POST', { anchor, body }).then((r) =>
        jsonOrThrow<{ id: string }>(r),
      ),
    resolvePlanComment: (id, commentId, resolved) =>
      send(`${issue(id)}/plan/comments/${encodeURIComponent(commentId)}`, 'PATCH', {
        resolved,
      }).then((r) => jsonOrThrow<{ ok: boolean }>(r)),
    approvePlan: (id) =>
      send(`${issue(id)}/plan/approve`, 'POST').then((r) =>
        planResult<{ approved: boolean; reason?: string }>(r),
      ),
    cancelPlan: (id) =>
      send(`${issue(id)}/plan/cancel`, 'POST').then((r) => jsonOrThrow<{ cancelled: boolean }>(r)),

    // ---- sequence (order) mode ----
    startOrder: (ticketIds, instructions) =>
      send(`${base}/orders`, 'POST', {
        ticketIds,
        ...(instructions ? { instructions } : {}),
      }).then((r) => planResult<{ started: boolean; runId?: string; reason?: string }>(r)),
    listOrders: () => getJson<{ orders: OrderDTO[] }>(`${base}/orders`).then((d) => d.orders),
    getOrder: (runId) => getJson<{ order: OrderDTO | null }>(order(runId)).then((d) => d.order),
    answerOrderQuestion: (runId, askId, answers) =>
      send(`${order(runId)}/answer`, 'POST', { askId, answers }).then((r) =>
        planResult<{ ok: boolean; reason?: string }>(r),
      ),
    reRunOrder: (runId, instructions) =>
      send(`${order(runId)}/rerun`, 'POST', instructions ? { instructions } : {}).then((r) =>
        planResult<{ ok: boolean; reason?: string }>(r),
      ),
    approveOrder: (runId, finalOrder, release = true) =>
      send(`${order(runId)}/approve`, 'POST', {
        ...(finalOrder ? { order: finalOrder } : {}),
        release,
      }).then((r) =>
        planResult<{
          approved: boolean;
          reason?: string;
          applied?: number;
          skipped?: string[];
          released?: boolean;
        }>(r),
      ),
    cancelOrder: (runId) =>
      send(`${order(runId)}/cancel`, 'POST').then((r) => jsonOrThrow<{ cancelled: boolean }>(r)),
    orderLogStream: (runId) => new EventSource(`${order(runId)}/logs`),

    // ---- factory ----
    listFactories: () => getJson<{ runs: FactoryRunDTO[] }>(`${base}/factory`).then((d) => d.runs),
    getFactory: (runId) =>
      getJson<FactoryDetailDTO>(`${base}/factory/${encodeURIComponent(runId)}`),
    startFactory: async (input) => {
      const r = await send(`${base}/factory`, 'POST', input);
      return r.status === 201 || r.status === 409
        ? ((await r.json()) as FactoryResultDTO)
        : fail(r);
    },
    factoryAction: (runId, action) =>
      send(`${base}/factory/${encodeURIComponent(runId)}/${action}`, 'POST').then((r) =>
        planResult<FactoryResultDTO>(r),
      ),

    // ---- pipeline ----
    pipeline: () => getJson<PipelineOverview>(`${base}/pipeline`),
    updatePipeline: (patch) =>
      send(`${base}/pipeline`, 'PATCH', patch).then((r) => jsonOrThrow<PipelineOverview>(r)),
    startPreview: (id) =>
      send(`${issue(id)}/preview`, 'POST').then((r) =>
        planResult<{ ok: true; url: string } | { ok: false; error: string }>(r),
      ),
    stopPreview: (id) =>
      send(`${issue(id)}/preview`, 'DELETE').then((r) => jsonOrThrow<{ stopped: boolean }>(r)),

    // ---- dev server ----
    devServerStatus: () => getJson<DevServerStatus>(`${base}/dev-server`),
    startDevServer: () =>
      send(`${base}/dev-server/start`, 'POST').then((r) =>
        jsonOrThrow<{ started: boolean; reason?: string }>(r),
      ),
    stopDevServer: () =>
      send(`${base}/dev-server/stop`, 'POST').then((r) => jsonOrThrow<{ stopped: boolean }>(r)),
  };
}
