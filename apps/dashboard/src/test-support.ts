/**
 * Test doubles for the multi-project dashboard API: a `DashboardHost` holding N fake
 * `ProjectSource`s. Every method is a `vi.fn()` so a test can assert routing (which project's
 * source a scoped request reached) as well as payload shape.
 */

import type {
  ActivityDTO,
  DashboardEvent,
  DashboardHost,
  MultiProjectDTO,
  OrchestratorSnapshot,
  ProjectActivity,
  ProjectSource,
} from '@symphony/core';
import { vi } from 'vitest';

export function seededSnapshot(identifier = 'MT-1'): OrchestratorSnapshot {
  return {
    generated_at: new Date(0).toISOString(),
    counts: { running: 1, claimed: 1, blocked: 1, retrying: 1, completed: 2, paused: 0 },
    paused: [],
    running: [
      {
        issue_id: 'r1',
        issue_identifier: identifier,
        state: 'In Progress',
        session_id: 's1',
        workspace_path: '/tmp/ws/MT-1',
        turn_count: 2,
        last_event: 'text_delta',
        started_at: new Date(0).toISOString(),
        tokens: {
          input_tokens: 100,
          output_tokens: 40,
          total_tokens: 140,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          cost_usd: 0.42,
        },
      },
    ],
    blocked: [
      {
        issue_id: 'b1',
        issue_identifier: 'MT-2',
        reason: 'needs a decision',
        blocked_at: new Date(0).toISOString(),
      },
    ],
    retrying: [
      {
        issue_id: 't1',
        issue_identifier: 'MT-3',
        attempt: 1,
        delay_type: 'failure',
        due_at: new Date(0).toISOString(),
        error: 'boom',
      },
    ],
    merge_failures: [],
    codex_totals: {
      input_tokens: 100,
      output_tokens: 40,
      total_tokens: 140,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      cost_usd: 0.42,
      seconds_running: 12,
    },
    rate_limits: null,
    usage_limited_until: null,
  };
}

function activityFor(projectId: string): ProjectActivity {
  return {
    project_id: projectId,
    open: true,
    status: 'running',
    last_error: null,
    running: 1,
    blocked: 1,
    retrying: 1,
    paused: 0,
    merge_failures: 0,
    plan_running: 0,
    order_running: 0,
    factory_running: 0,
    dev_server_running: false,
    running_issues: [{ issue_id: 'r1', identifier: 'MT-1', started_at: new Date(0).toISOString() }],
  };
}

/**
 * One open project. `identifier` seeds the snapshot/`findIssue` lookup so a test can prove that a
 * scoped request hit THIS project and not its sibling.
 */
export function fakeProjectSource(projectId: string, identifier = 'MT-1'): ProjectSource {
  const snap = seededSnapshot(identifier);
  return {
    projectId,
    snapshot: () => snap,
    runtimeInfo: () => ({
      backend: 'claude-sdk',
      branch_prefix: 'symphony/',
      max_concurrent_agents: 4,
      max_concurrent_plans: 3,
      poll_interval_ms: 5000,
      max_turns: 6,
      max_continuations: 50,
      stall_timeout_ms: 900_000,
      active_states: ['Todo', 'In Progress'],
      terminal_states: ['Done', 'Cancelled'],
      review_state: 'Human Review',
      backlog_state: 'Backlog',
      in_progress_state: 'In Progress',
      workspace_mode: 'single_dir',
    }),
    requestRefresh: vi.fn().mockResolvedValue({ coalesced: false }),
    findIssue: (id: string) => snap.running.find((r) => r.issue_identifier === id) ?? null,
    capabilities: () => ({
      open: true,
      board: true,
      write: true,
      order: true,
      factory: true,
      dev_server: false,
      plan: true,
    }),
    activity: () => activityFor(projectId),
    getBoard: vi.fn().mockResolvedValue({
      states: [
        { id: 's1', name: 'Todo', type: 'unstarted', position: 0 },
        { id: 's2', name: 'Done', type: 'completed', position: 1 },
      ],
      columns: {
        Todo: [
          {
            id: 'i1',
            identifier,
            title: 'a',
            state: 'Todo',
            priority: null,
            type: null,
            rank: null,
            blocked_by: [],
            labels: [],
            url: null,
            status: 'running',
            createdAt: null,
            updatedAt: null,
            plan_status: null,
            held: null,
            pipeline: null,
          },
        ],
        Done: [],
      },
    }),
    getIssueDetail: vi.fn().mockResolvedValue(null),
    listStates: vi
      .fn()
      .mockResolvedValue([{ id: 's1', name: 'Todo', type: 'unstarted', position: 0 }]),
    listLabels: vi.fn().mockResolvedValue([{ id: 'l1', name: 'docs' }]),
    createTicket: vi.fn().mockResolvedValue({ id: 'new1', identifier: `${projectId}-9` }),
    moveIssue: vi.fn().mockResolvedValue(undefined),
    updateIssue: vi.fn().mockResolvedValue(undefined),
    addComment: vi.fn().mockResolvedValue(undefined),
    deleteIssue: vi.fn().mockResolvedValue({ deleted: true }),
    addAttachment: vi
      .fn()
      .mockResolvedValue({ url: `/api/v1/uploads/${projectId}/u/x.png`, title: 'x.png' }),
    removeAttachment: vi.fn().mockResolvedValue({ removed: true }),
    listSessions: () => [
      {
        issue_id: 'r1',
        subject_issue_id: 'r1',
        role: 'implementer',
        issue_identifier: identifier,
        state: 'In Progress',
        session_id: 's1',
        tmux_session: null,
        pid: null,
        backend: 'claude-sdk',
        started_at: new Date(0).toISOString(),
        last_event: 'text_delta',
        last_event_at: new Date(0).toISOString(),
        last_action: 'Edit: index.ts',
        turn_count: 2,
        continuation_count: 0,
        workspace_path: null,
        tokens: {
          input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          cost_usd: 0,
        },
        todos: null,
        todo_progress: null,
      },
    ],
    terminate: vi.fn().mockResolvedValue({ terminated: true }),
    terminateAll: vi.fn().mockResolvedValue({ terminated: 2 }),
    unblock: vi.fn().mockResolvedValue({ unblocked: true }),
    subscribeLogs: vi.fn().mockReturnValue(() => {}),
    getPlan: vi.fn().mockResolvedValue(null),
    startPlan: vi.fn().mockResolvedValue({ started: true }),
    answerPlanQuestion: vi.fn().mockResolvedValue({ ok: true }),
    revisePlan: vi.fn().mockResolvedValue({ ok: true }),
    editPlan: vi.fn().mockResolvedValue({ ok: true }),
    addPlanComment: vi.fn().mockResolvedValue({ id: 'c1' }),
    resolvePlanComment: vi.fn().mockResolvedValue({ ok: true }),
    approvePlan: vi.fn().mockResolvedValue({ approved: true }),
    cancelPlan: vi.fn().mockResolvedValue({ cancelled: true }),
    listFactories: vi.fn().mockResolvedValue([]),
    getFactory: vi.fn().mockResolvedValue(null),
    startFactory: vi.fn().mockResolvedValue({ ok: true, run: { runId: 'f1' } }),
    factoryAction: vi.fn().mockResolvedValue({ ok: false, error: 'not now' }),
    pipeline: vi.fn().mockResolvedValue({ unavailable: null, agents: [], live: [] }),
    startPreview: vi.fn().mockResolvedValue({ ok: true, url: 'http://localhost:4100' }),
    stopPreview: vi.fn().mockResolvedValue({ stopped: true }),
    startOrder: vi.fn().mockResolvedValue({ started: true, runId: 'run-1' }),
    getOrder: vi.fn().mockResolvedValue(null),
    listOrders: vi.fn().mockResolvedValue([]),
    answerOrderQuestion: vi.fn().mockResolvedValue({ ok: true }),
    reRunOrder: vi.fn().mockResolvedValue({ ok: true }),
    approveOrder: vi
      .fn()
      .mockResolvedValue({ approved: true, applied: 2, skipped: [], released: true }),
    cancelOrder: vi.fn().mockResolvedValue({ cancelled: true }),
    devServerStatus: () => ({ configured: false, running: false }),
  };
}

export interface FakeHostOptions {
  /** Open projects, by id. Defaults to a single `alpha`. */
  open?: Record<string, ProjectSource>;
  /** Registered/scaffolded but NOT open — these 409 instead of 404. */
  known?: string[];
}

export interface FakeHost extends DashboardHost {
  /** The open projects, mutable so a test can open/close mid-run. */
  readonly sources: Map<string, ProjectSource>;
  readonly knownIds: Set<string>;
  /** Push an event to every SSE subscriber. */
  emit(ev: DashboardEvent): void;
  /** How many subscribers the server currently holds. */
  subscriberCount(): number;
}

function projectRowFor(projectId: string, open: boolean): MultiProjectDTO {
  return {
    project_id: projectId,
    name: projectId,
    repo: `~/code/${projectId}`,
    repo_path: `/home/u/code/${projectId}`,
    identifier: projectId.slice(0, 3).toUpperCase(),
    registered: true,
    open,
    status: open ? 'running' : null,
    last_error: null,
    started_at: open ? new Date(0).toISOString() : null,
    config_dir: null,
    dev_server: null,
    dev_server_running: false,
    counts: open ? { running: 1, blocked: 1 } : null,
  };
}

export function fakeHost(opts: FakeHostOptions = {}): FakeHost {
  const sources = new Map<string, ProjectSource>(
    Object.entries(opts.open ?? { alpha: fakeProjectSource('alpha') }),
  );
  const knownIds = new Set<string>(opts.known ?? []);
  const subscribers = new Set<(ev: DashboardEvent) => void>();

  const activity = (): ActivityDTO => {
    const projects = [...sources.values()].map((s) => s.activity());
    return {
      global: {
        running: projects.reduce((n, p) => n + p.running, 0),
        slots_free: 3,
        max_concurrent_agents: 4,
        blocked: projects.reduce((n, p) => n + p.blocked, 0),
        open_projects: projects.length,
      },
      projects,
    };
  };

  return {
    sources,
    knownIds,
    emit: (ev) => {
      for (const cb of subscribers) cb(ev);
    },
    subscriberCount: () => subscribers.size,

    project: (id) => sources.get(id),
    knows: (id) => sources.has(id) || knownIds.has(id),
    capabilities: () => ({
      projects: true,
      settings: true,
      usage_limits: true,
      multi_project: true,
    }),
    activity,
    listProjects: vi.fn(async () => ({
      projects: [
        ...[...sources.keys()].map((id) => projectRowFor(id, true)),
        ...[...knownIds].map((id) => projectRowFor(id, false)),
      ],
    })),
    createProject: vi.fn().mockResolvedValue(projectRowFor('beta', false)),
    updateProject: vi.fn().mockResolvedValue(projectRowFor('alpha', true)),
    removeProject: vi.fn().mockResolvedValue({ removed: true }),
    openProject: vi.fn().mockResolvedValue({ opened: true }),
    closeProject: vi.fn().mockResolvedValue({ closed: true }),
    getSettings: () => ({
      agent: {
        backend: 'claude-sdk',
        model: null,
        permission_mode: 'bypassPermissions',
        max_turns: 6,
        max_continuations: 50,
        max_concurrent_agents: 4,
        max_concurrent_plans: 3,
        max_retry_backoff_ms: 300_000,
        turn_timeout_ms: 3_600_000,
        stall_timeout_ms: 900_000,
        tmux: false,
        max_budget_usd: null,
        config_dir: null,
      },
      polling: { interval_ms: 5000 },
      workspace: { branch_prefix: 'symphony/', mode: 'single_dir', merge_on_accept: true },
      plan: { qa_mode: 'live' },
    }),
    updatePipeline: vi.fn().mockResolvedValue(undefined),
    updateSettings: vi.fn().mockResolvedValue(undefined),
    getUsageLimits: vi.fn().mockResolvedValue({
      available: true,
      fiveHour: { utilization: 18, resetsAt: new Date(0).toISOString() },
      sevenDay: { utilization: 74, resetsAt: new Date(0).toISOString() },
      fetchedAt: new Date(0).toISOString(),
    }),
    startDevServer: vi.fn().mockResolvedValue({ started: false, reason: 'not_configured' }),
    stopDevServer: vi.fn().mockResolvedValue({ stopped: false }),
    resolveUpload: vi.fn().mockReturnValue(null),
    terminateAll: vi.fn().mockResolvedValue({ terminated: 3, per_project: { alpha: 2, beta: 1 } }),
    subscribeEvents: (cb) => {
      subscribers.add(cb);
      return () => {
        subscribers.delete(cb);
      };
    },
  };
}

/** Build a multipart/form-data body (fields + one optional file). */
export function multipart(parts: {
  fields?: Record<string, string>;
  file?: { name: string; content: string };
}): { headers: Record<string, string>; payload: string } {
  const b = '----symphonytest';
  const lines: string[] = [];
  for (const [k, v] of Object.entries(parts.fields ?? {})) {
    lines.push(`--${b}`, `Content-Disposition: form-data; name="${k}"`, '', v);
  }
  if (parts.file) {
    lines.push(
      `--${b}`,
      `Content-Disposition: form-data; name="files"; filename="${parts.file.name}"`,
      'Content-Type: text/plain',
      '',
      parts.file.content,
    );
  }
  lines.push(`--${b}--`, '');
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${b}` },
    payload: lines.join('\r\n'),
  };
}
