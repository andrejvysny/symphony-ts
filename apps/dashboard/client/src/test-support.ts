/**
 * Browser-side test doubles for the SPA: a routed `fetch` stub that records every call, and a fake
 * `EventSource` the test drives by hand. Both are installed onto `globalThis`, so the real modules
 * under test stay untouched.
 */

import type {
  ActivityDTO,
  BoardIssueDTO,
  BoardData,
  FactoryDetailDTO,
  HelloEvent,
  HostCapabilities,
  PipelineAgentInfo,
  PipelineOverview,
  ProjectActivity,
  ProjectCapabilities,
  ProjectDTO,
  RuntimeInfo,
  SettingsDTO,
  StateSnapshot,
} from './api.js';

export interface FetchCall {
  url: string;
  method: string;
  /** The parsed JSON body, when one was sent. */
  body?: unknown;
}

/** A minimal `Response` — only what `api.ts` reads (`ok`/`status`/`json()`). */
export function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    json: async () => body,
  } as unknown as Response;
}

export function errorResponse(status: number, code: string): Response {
  return jsonResponse({ error: { code, message: code } }, status);
}

export function hostCaps(over: Partial<HostCapabilities> = {}): HostCapabilities {
  return { projects: true, settings: true, usage_limits: false, multi_project: true, ...over };
}

export function projectCaps(over: Partial<ProjectCapabilities> = {}): ProjectCapabilities {
  return {
    open: true,
    board: true,
    write: true,
    order: false,
    factory: false,
    dev_server: false,
    plan: false,
    ...over,
  };
}

export function project(id: string, name: string, over: Partial<ProjectDTO> = {}): ProjectDTO {
  return {
    project_id: id,
    name,
    repo: `/repos/${id}`,
    repo_path: `/repos/${id}`,
    identifier: id.toUpperCase(),
    registered: true,
    open: true,
    status: 'running',
    last_error: null,
    started_at: new Date().toISOString(),
    config_dir: null,
    dev_server: null,
    dev_server_running: false,
    counts: { running: 0, blocked: 0 },
    ...over,
  };
}

export function projectActivity(id: string, over: Partial<ProjectActivity> = {}): ProjectActivity {
  return {
    project_id: id,
    open: true,
    status: 'running',
    last_error: null,
    running: 0,
    blocked: 0,
    retrying: 0,
    paused: 0,
    merge_failures: 0,
    plan_running: 0,
    order_running: 0,
    factory_running: 0,
    dev_server_running: false,
    running_issues: [],
    ...over,
  };
}

export function activity(projects: ProjectActivity[], maxAgents = 4): ActivityDTO {
  const running = projects.reduce((n, p) => n + p.running, 0);
  return {
    global: {
      running,
      slots_free: Math.max(0, maxAgents - running),
      max_concurrent_agents: maxAgents,
      blocked: projects.reduce((n, p) => n + p.blocked, 0),
      open_projects: projects.length,
    },
    projects,
  };
}

export function emptyBoard(): BoardData {
  return {
    states: [
      { id: 'Backlog', name: 'Backlog', type: 'backlog', position: 0 },
      { id: 'Todo', name: 'Todo', type: 'unstarted', position: 1 },
      { id: 'In Progress', name: 'In Progress', type: 'started', position: 2 },
      { id: 'Review', name: 'Review', type: 'started', position: 3 },
      { id: 'Done', name: 'Done', type: 'completed', position: 4 },
    ],
    columns: { Backlog: [], Todo: [], 'In Progress': [], Review: [], Done: [] },
  };
}

export function boardIssue(
  id: string,
  state: string,
  over: Partial<BoardIssueDTO> = {},
): BoardIssueDTO {
  return {
    id,
    identifier: id,
    title: `Title of ${id}`,
    state,
    priority: null,
    type: null,
    rank: null,
    blocked_by: [],
    labels: [],
    url: null,
    status: 'idle',
    createdAt: null,
    updatedAt: null,
    plan_status: null,
    held: null,
    pipeline: null,
    ...over,
  } as BoardIssueDTO;
}

export function boardOf(...issues: BoardIssueDTO[]): BoardData {
  const board = emptyBoard();
  for (const i of issues) (board.columns[i.state] ??= []).push(i);
  return board;
}

function agentInfo(
  id: string,
  phase: PipelineAgentInfo['phase'],
  over: Partial<PipelineAgentInfo> = {},
): PipelineAgentInfo {
  return {
    id,
    name: `${id} agent`,
    description: `What ${id} does`,
    phase,
    enabled: true,
    optional: true,
    custom: false,
    model: null,
    effort: null,
    instructions: null,
    ...over,
  };
}

/** Acceptance and security review are on, QA is off. */
export function pipelineOverview(over: Partial<PipelineOverview> = {}): PipelineOverview {
  return {
    unavailable: null,
    settings: {
      board_tickets: true,
      auto_accept: false,
      check_command: 'pnpm test',
      max_rework_rounds: 3,
      max_ticket_cost_usd: null,
      post_merge_check: true,
      deploy_command: null,
      smoke_command: null,
      rollback_command: null,
      preview: null,
    },
    agents: [
      agentInfo('implementer', 'build', { optional: false }),
      agentInfo('verifier', 'review'),
      agentInfo('security', 'review'),
      agentInfo('qa', 'review', { enabled: false }),
      agentInfo('incident', 'release'),
    ],
    live: [],
    metrics: { merged: 0, firstPass: 0, reworks: 0, avgCostUsd: 0, waiting: 0, rejections: [] },
    ...over,
  };
}

export function emptySnapshot(): StateSnapshot {
  return {
    counts: { running: 0, claimed: 0, blocked: 0, retrying: 0, completed: 0, paused: 0 },
    paused: [],
    blocked: [],
    retrying: [],
    merge_failures: [],
    codex_totals: {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 0,
      seconds_running: 0,
    },
  };
}

export function runtimeInfo(): RuntimeInfo {
  return {
    backend: 'claude-sdk',
    branch_prefix: 'symphony/',
    max_concurrent_agents: 4,
    max_concurrent_plans: 2,
    poll_interval_ms: 5000,
    max_turns: 2,
    max_continuations: 1,
    stall_timeout_ms: 900000,
    active_states: ['Todo', 'In Progress'],
    terminal_states: ['Done', 'Cancelled'],
    review_state: 'Review',
    backlog_state: 'Backlog',
    in_progress_state: 'In Progress',
    workspace_mode: 'worktree',
  };
}

export function settingsDTO(): SettingsDTO {
  return {
    agent: {
      backend: 'claude-sdk',
      model: null,
      permission_mode: 'bypassPermissions',
      max_turns: 2,
      max_continuations: 1,
      max_concurrent_agents: 4,
      max_concurrent_plans: 2,
      max_retry_backoff_ms: 60000,
      turn_timeout_ms: 1800000,
      stall_timeout_ms: 900000,
      tmux: false,
      max_budget_usd: null,
      config_dir: null,
    },
    polling: { interval_ms: 5000 },
    workspace: { branch_prefix: 'symphony/', mode: 'worktree', merge_on_accept: true },
    plan: { qa_mode: 'live' },
  };
}

/** What a scoped `/api/v1/projects/:id/...` route should answer for one project. */
export interface ScopedFixture {
  board?: BoardData;
  state?: StateSnapshot;
  sessions?: { sessions: [] };
  meta?: RuntimeInfo;
  capabilities?: ProjectCapabilities;
  factory?: FactoryDetailDTO;
  pipeline?: PipelineOverview;
  /** When set, EVERY scoped route for this project fails with this status+code. */
  fail?: { status: number; code: string };
}

export interface FetchStubOptions {
  projects: ProjectDTO[];
  activity: ActivityDTO;
  hostCapabilities?: HostCapabilities;
  scoped?: Record<string, ScopedFixture>;
}

export interface FetchStub {
  calls: FetchCall[];
  /** Calls whose path contains `fragment` (a cheap "did we hit this endpoint?" assertion). */
  matching(fragment: string): FetchCall[];
  options: FetchStubOptions;
}

const SCOPED_RE = /^\/api\/v1\/projects\/([^/]+)\/(.+)$/;

/** Install a routed `fetch` on `globalThis`; returns the recorder. */
export function installFetch(options: FetchStubOptions): FetchStub {
  const calls: FetchCall[] = [];
  const stub: FetchStub = {
    calls,
    matching: (fragment) => calls.filter((c) => c.url.includes(fragment)),
    options,
  };

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ url, method, ...(body !== undefined ? { body } : {}) });
    const path = url.split('?')[0] ?? url;

    if (path === '/api/v1/capabilities')
      return Promise.resolve(jsonResponse(stub.options.hostCapabilities ?? hostCaps()));
    if (path === '/api/v1/activity') return Promise.resolve(jsonResponse(stub.options.activity));
    if (path === '/api/v1/projects' && method === 'GET')
      return Promise.resolve(jsonResponse({ projects: stub.options.projects }));
    if (path === '/api/v1/settings') return Promise.resolve(jsonResponse(settingsDTO()));
    if (path === '/api/v1/system')
      return Promise.resolve(jsonResponse({ api_version: 2, server_version: 'test' }));

    const m = SCOPED_RE.exec(path);
    if (m) {
      const [, projectId, rest] = m as unknown as [string, string, string];
      const fx = stub.options.scoped?.[projectId] ?? {};
      if (fx.fail) return Promise.resolve(errorResponse(fx.fail.status, fx.fail.code));
      switch (rest) {
        case 'board':
          return Promise.resolve(jsonResponse(fx.board ?? emptyBoard()));
        case 'state':
          return Promise.resolve(jsonResponse(fx.state ?? emptySnapshot()));
        case 'sessions':
          return Promise.resolve(jsonResponse(fx.sessions ?? { sessions: [] }));
        case 'meta':
          return Promise.resolve(jsonResponse(fx.meta ?? runtimeInfo()));
        case 'capabilities':
          return Promise.resolve(jsonResponse(fx.capabilities ?? projectCaps()));
        case 'pipeline':
          return Promise.resolve(jsonResponse(fx.pipeline ?? {}));
        case 'factory':
          return Promise.resolve(jsonResponse({ runs: fx.factory ? [fx.factory.run] : [] }));
        default:
          if (fx.factory && rest === `factory/${fx.factory.run.runId}`)
            return Promise.resolve(jsonResponse(fx.factory));
          return Promise.resolve(jsonResponse({}));
      }
    }
    return Promise.resolve(errorResponse(404, 'not_found'));
  }) as typeof fetch;

  return stub;
}

type Listener = (ev: MessageEvent) => void;

/** A hand-driven `EventSource`: the test decides when `hello` / messages / errors arrive. */
export class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static last(): FakeEventSource {
    const es = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    if (!es) throw new Error('no EventSource was opened');
    return es;
  }

  onopen: (() => void) | null = null;
  onmessage: Listener | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private readonly named = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: Listener): void {
    const list = this.named.get(type) ?? [];
    list.push(cb);
    this.named.set(type, list);
  }

  removeEventListener(type: string, cb: Listener): void {
    this.named.set(
      type,
      (this.named.get(type) ?? []).filter((x) => x !== cb),
    );
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.();
  }

  hello(payload: Omit<HelloEvent, 'type'>): void {
    const ev = { data: JSON.stringify({ type: 'hello', ...payload }) } as MessageEvent;
    for (const cb of this.named.get('hello') ?? []) cb(ev);
  }

  message(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  error(): void {
    this.onerror?.();
  }
}

export function installEventSource(): typeof FakeEventSource {
  FakeEventSource.instances = [];
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  return FakeEventSource;
}
