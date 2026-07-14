import type { OrchestratorSnapshot } from '@symphony/core';
import { describe, expect, it, vi } from 'vitest';
import { createDashboardServer, type DashboardSource } from './server.js';

function seededSnapshot(): OrchestratorSnapshot {
  return {
    generated_at: new Date(0).toISOString(),
    counts: { running: 1, claimed: 1, blocked: 1, retrying: 1, completed: 2, paused: 0 },
    paused: [],
    running: [
      {
        issue_id: 'r1',
        issue_identifier: 'MT-1',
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
  };
}

function fakeSource(): DashboardSource {
  const snap = seededSnapshot();
  return {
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
    findIssue: (id) => snap.running.find((r) => r.issue_identifier === id) ?? null,
    requestRefresh: vi.fn().mockResolvedValue({ coalesced: false }),
    capabilities: () => ({
      board: true,
      write: true,
      projects: true,
      settings: true,
      usage_limits: true,
      order: true,
      activeProject: true,
      dev_server: false,
    }),
    listProjects: vi.fn().mockResolvedValue({
      projects: [
        {
          project_id: 'p1',
          name: 'Alpha',
          identifier: 'ALP',
          repo: '~/code/alpha',
          registered: true,
          active: true,
        },
      ],
      active_project_id: 'p1',
    }),
    switchProject: vi.fn().mockResolvedValue({ switched: true }),
    createProject: vi.fn().mockResolvedValue({
      project_id: 'p2',
      name: 'Beta',
      identifier: 'BET',
      repo: '~/code/beta',
      registered: true,
      active: false,
    }),
    updateProject: vi.fn().mockResolvedValue({
      project_id: 'p1',
      name: 'Alpha renamed',
      identifier: 'ALP',
      repo: '~/code/alpha',
      repo_path: '/home/u/code/alpha',
      registered: true,
      active: true,
    }),
    removeProject: vi.fn().mockResolvedValue({ removed: true }),
    closeProject: vi.fn().mockResolvedValue({ closed: true }),
    devServerStatus: () => ({ configured: false, running: false }),
    startDevServer: vi.fn().mockResolvedValue({ started: false, reason: 'not_configured' }),
    stopDevServer: vi.fn().mockResolvedValue({ stopped: false }),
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
    updateSettings: vi.fn().mockResolvedValue(undefined),
    getUsageLimits: vi.fn().mockResolvedValue({
      available: true,
      fiveHour: { utilization: 18, resetsAt: new Date(0).toISOString() },
      sevenDay: { utilization: 74, resetsAt: new Date(0).toISOString() },
      fetchedAt: new Date(0).toISOString(),
    }),
    getBoard: vi.fn().mockResolvedValue({
      states: [
        { id: 's1', name: 'Todo', type: 'unstarted', position: 0 },
        { id: 's2', name: 'Done', type: 'completed', position: 1 },
      ],
      columns: {
        Todo: [
          {
            id: 'i1',
            identifier: 'MT-1',
            title: 'a',
            state: 'Todo',
            priority: null,
            labels: [],
            url: null,
            status: 'running',
          },
        ],
        Done: [],
      },
    }),
    listStates: vi
      .fn()
      .mockResolvedValue([{ id: 's1', name: 'Todo', type: 'unstarted', position: 0 }]),
    listLabels: vi.fn().mockResolvedValue([{ id: 'l1', name: 'docs' }]),
    getIssueDetail: vi.fn().mockResolvedValue(null),
    createTicket: vi.fn().mockResolvedValue({ id: 'new1', identifier: 'MT-9' }),
    resolveUpload: () => null,
    moveIssue: vi.fn().mockResolvedValue(undefined),
    updateIssue: vi.fn().mockResolvedValue(undefined),
    addComment: vi.fn().mockResolvedValue(undefined),
    deleteIssue: vi.fn().mockResolvedValue({ deleted: true }),
    addAttachment: vi.fn().mockResolvedValue({ url: '/api/v1/uploads/p1/u/x.png', title: 'x.png' }),
    removeAttachment: vi.fn().mockResolvedValue({ removed: true }),
    listSessions: () => [
      {
        issue_id: 'r1',
        issue_identifier: 'MT-1',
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
    getPlan: vi.fn().mockResolvedValue(null),
    startPlan: vi.fn().mockResolvedValue({ started: true }),
    answerPlanQuestion: vi.fn().mockResolvedValue({ ok: true }),
    revisePlan: vi.fn().mockResolvedValue({ ok: true }),
    editPlan: vi.fn().mockResolvedValue({ ok: true }),
    addPlanComment: vi.fn().mockResolvedValue({ id: 'c1' }),
    resolvePlanComment: vi.fn().mockResolvedValue({ ok: true }),
    approvePlan: vi.fn().mockResolvedValue({ approved: true }),
    cancelPlan: vi.fn().mockResolvedValue({ cancelled: true }),
    startOrder: vi.fn().mockResolvedValue({ started: true, runId: 'run-1' }),
    getOrder: vi.fn().mockResolvedValue(null),
    listOrders: vi.fn().mockResolvedValue([]),
    answerOrderQuestion: vi.fn().mockResolvedValue({ ok: true }),
    reRunOrder: vi.fn().mockResolvedValue({ ok: true }),
    approveOrder: vi
      .fn()
      .mockResolvedValue({ approved: true, applied: 2, skipped: [], released: true }),
    cancelOrder: vi.fn().mockResolvedValue({ cancelled: true }),
    subscribeLogs: vi.fn().mockReturnValue(() => {}),
    subscribeBoard: vi.fn().mockReturnValue(() => {}),
  };
}

function multipart(parts: {
  fields?: Record<string, string>;
  file?: { name: string; content: string };
}): {
  headers: Record<string, string>;
  payload: string;
} {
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

describe('dashboard server', () => {
  it('serves the HTML dashboard at /', async () => {
    const app = createDashboardServer(fakeSource());
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('Symphony');
    await app.close();
  });

  it('returns the state snapshot as JSON', async () => {
    const app = createDashboardServer(fakeSource());
    const res = await app.inject({ method: 'GET', url: '/api/v1/state' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.counts.running).toBe(1);
    expect(body.codex_totals.total_tokens).toBe(140);
    await app.close();
  });

  it('returns runtime meta as JSON', async () => {
    const app = createDashboardServer(fakeSource());
    const res = await app.inject({ method: 'GET', url: '/api/v1/meta' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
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
      workspace_mode: 'single_dir',
    });
    expect((await app.inject({ method: 'POST', url: '/api/v1/meta' })).statusCode).toBe(405);
    expect((await app.inject({ method: 'PUT', url: '/api/v1/meta' })).statusCode).toBe(405);
    await app.close();
  });

  it('lists project labels', async () => {
    const app = createDashboardServer(fakeSource());
    const res = await app.inject({ method: 'GET', url: '/api/v1/labels' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{ id: 'l1', name: 'docs' }]);
    await app.close();
  });

  it('edits an issue and rejects an empty edit', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const ok = await app.inject({
      method: 'PATCH',
      url: '/api/v1/issues/i1',
      payload: { title: 'Renamed', priority: 2, labels: ['docs'] },
    });
    expect(ok.statusCode).toBe(200);
    expect(source.updateIssue).toHaveBeenCalledWith('i1', {
      title: 'Renamed',
      priority: 2,
      labels: ['docs'],
    });
    const empty = await app.inject({ method: 'PATCH', url: '/api/v1/issues/i1', payload: {} });
    expect(empty.statusCode).toBe(400);
    await app.close();
  });

  it('accepts a valid complexity edit, null clears it, invalid values 400', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const ok = await app.inject({
      method: 'PATCH',
      url: '/api/v1/issues/i1',
      payload: { complexity: 'complex' },
    });
    expect(ok.statusCode).toBe(200);
    expect(source.updateIssue).toHaveBeenCalledWith('i1', { complexity: 'complex' });
    const cleared = await app.inject({
      method: 'PATCH',
      url: '/api/v1/issues/i1',
      payload: { complexity: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(source.updateIssue).toHaveBeenLastCalledWith('i1', { complexity: null });
    const bad = await app.inject({
      method: 'PATCH',
      url: '/api/v1/issues/i1',
      payload: { complexity: 'huge' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_complexity');
    await app.close();
  });

  it('exposes enriched session signals', async () => {
    const app = createDashboardServer(fakeSource());
    const res = await app.inject({ method: 'GET', url: '/api/v1/sessions' });
    const s = res.json().sessions[0];
    expect(s.backend).toBe('claude-sdk');
    expect(s.last_action).toBe('Edit: index.ts');
    expect(s.continuation_count).toBe(0);
    await app.close();
  });

  it('returns a known issue and 404 for unknown', async () => {
    const app = createDashboardServer(fakeSource());
    const ok = await app.inject({ method: 'GET', url: '/api/v1/MT-1' });
    expect(ok.statusCode).toBe(200);
    const missing = await app.inject({ method: 'GET', url: '/api/v1/NOPE-9' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('issue_not_found');
    await app.close();
  });

  it('accepts POST /api/v1/refresh with 202', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const res = await app.inject({ method: 'POST', url: '/api/v1/refresh' });
    expect(res.statusCode).toBe(202);
    expect(res.json().operations).toEqual(['poll', 'reconcile']);
    expect(source.requestRefresh).toHaveBeenCalled();
    await app.close();
  });

  it('POST /api/v1/sessions/:id/unblock clears a blocked issue', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const res = await app.inject({ method: 'POST', url: '/api/v1/sessions/mem-1/unblock' });
    expect(res.statusCode).toBe(200);
    expect(res.json().unblocked).toBe(true);
    expect(source.unblock).toHaveBeenCalledWith('mem-1');
    await app.close();
  });

  it('starts a plan run and routes answers / approve / comments', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);

    const start = await app.inject({ method: 'POST', url: '/api/v1/issues/i1/plan' });
    expect(start.statusCode).toBe(200);
    expect(source.startPlan).toHaveBeenCalledWith('i1', undefined);

    // Custom instructions from the plan-start panel are forwarded (trimmed) to the source.
    const startWithInstr = await app.inject({
      method: 'POST',
      url: '/api/v1/issues/i1/plan',
      payload: { instructions: '  focus on the parser  ' },
    });
    expect(startWithInstr.statusCode).toBe(200);
    expect(source.startPlan).toHaveBeenCalledWith('i1', 'focus on the parser');

    const answer = await app.inject({
      method: 'POST',
      url: '/api/v1/issues/i1/plan/answer',
      payload: { askId: 'a1', answers: { q1: 'A' } },
    });
    expect(answer.statusCode).toBe(200);
    expect(source.answerPlanQuestion).toHaveBeenCalledWith('i1', 'a1', { q1: 'A' });

    const edit = await app.inject({
      method: 'PUT',
      url: '/api/v1/issues/i1/plan/markdown',
      payload: { markdown: '# Plan' },
    });
    expect(edit.statusCode).toBe(200);

    const comment = await app.inject({
      method: 'POST',
      url: '/api/v1/issues/i1/plan/comments',
      payload: { anchor: { exact: 'do it' }, body: 'scope down' },
    });
    expect(comment.statusCode).toBe(201);
    expect(comment.json().id).toBe('c1');

    const approve = await app.inject({ method: 'POST', url: '/api/v1/issues/i1/plan/approve' });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().approved).toBe(true);
    await app.close();
  });

  it('returns 409 when a plan action is rejected, and 400 on bad input', async () => {
    const source = fakeSource();
    (source.startPlan as ReturnType<typeof vi.fn>).mockResolvedValue({
      started: false,
      reason: 'no available agent slot',
    });
    const app = createDashboardServer(source);
    const busy = await app.inject({ method: 'POST', url: '/api/v1/issues/i1/plan' });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().reason).toMatch(/slot/);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/issues/i1/plan/answer',
      payload: { answers: {} },
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it('serves /healthz', async () => {
    const app = createDashboardServer(fakeSource());
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ok');
    await app.close();
  });

  it('rate-limits rapid /api/v1/refresh calls', async () => {
    const app = createDashboardServer(fakeSource());
    const first = await app.inject({ method: 'POST', url: '/api/v1/refresh' });
    const second = await app.inject({ method: 'POST', url: '/api/v1/refresh' });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(429);
    await app.close();
  });

  it('returns 405 for disallowed methods on known routes', async () => {
    const app = createDashboardServer(fakeSource());
    const res = await app.inject({ method: 'POST', url: '/api/v1/state' });
    expect(res.statusCode).toBe(405);
    const res2 = await app.inject({ method: 'GET', url: '/api/v1/refresh' });
    expect(res2.statusCode).toBe(405);
    await app.close();
  });

  it('serves the board grouped by state', async () => {
    const app = createDashboardServer(fakeSource());
    const res = await app.inject({ method: 'GET', url: '/api/v1/board' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.states.map((s: { name: string }) => s.name)).toEqual(['Todo', 'Done']);
    expect(body.columns.Todo).toHaveLength(1);
    await app.close();
  });

  it('serves workflow states and sessions', async () => {
    const app = createDashboardServer(fakeSource());
    expect((await app.inject({ method: 'GET', url: '/api/v1/states' })).statusCode).toBe(200);
    const sessions = await app.inject({ method: 'GET', url: '/api/v1/sessions' });
    expect(sessions.json().sessions).toHaveLength(1);
    await app.close();
  });

  it('creates a ticket from multipart with a file', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const { headers, payload } = multipart({
      fields: { title: 'Hello ticket', description: 'do it', stateId: 's1' },
      file: { name: 'a.txt', content: 'file-body' },
    });
    const res = await app.inject({ method: 'POST', url: '/api/v1/tickets', headers, payload });
    expect(res.statusCode).toBe(201);
    expect(res.json().identifier).toBe('MT-9');
    expect(source.createTicket).toHaveBeenCalledOnce();
    const arg = (source.createTicket as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(arg.title).toBe('Hello ticket');
    expect(arg.files).toHaveLength(1);
    expect(arg.files[0].filename).toBe('a.txt');
    await app.close();
  });

  it('rejects a ticket without a title', async () => {
    const app = createDashboardServer(fakeSource());
    const { headers, payload } = multipart({ fields: { description: 'no title' } });
    const res = await app.inject({ method: 'POST', url: '/api/v1/tickets', headers, payload });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('moves an issue to a new state', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/issues/i1/state',
      payload: { stateId: 's2' },
    });
    expect(res.statusCode).toBe(200);
    expect(source.moveIssue).toHaveBeenCalledWith('i1', 's2');
    const bad = await app.inject({ method: 'PATCH', url: '/api/v1/issues/i1/state', payload: {} });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it('exposes capabilities', async () => {
    const app = createDashboardServer(fakeSource());
    const res = await app.inject({ method: 'GET', url: '/api/v1/capabilities' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      board: true,
      write: true,
      projects: true,
      settings: true,
      usage_limits: true,
      order: true,
      activeProject: true,
      dev_server: false,
    });
    expect((await app.inject({ method: 'POST', url: '/api/v1/capabilities' })).statusCode).toBe(
      405,
    );
    await app.close();
  });

  it('starts an ordering run and routes approve to the source', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);

    const tooFew = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      payload: { ticketIds: ['a'] },
    });
    expect(tooFew.statusCode).toBe(400);
    expect(tooFew.json().error.code).toBe('need_two_tickets');

    const started = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      payload: { ticketIds: ['a', 'b', 'c'], instructions: 'go' },
    });
    expect(started.statusCode).toBe(200);
    expect(started.json().runId).toBe('run-1');
    expect(source.startOrder).toHaveBeenCalledWith(['a', 'b', 'c'], 'go');

    const approve = await app.inject({
      method: 'POST',
      url: '/api/v1/orders/run-1/approve',
      payload: { order: ['a', 'b', 'c'] },
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().applied).toBe(2);
    // release defaults to true (queue to entry lane).
    expect(source.approveOrder).toHaveBeenCalledWith('run-1', ['a', 'b', 'c'], true);

    // release:false → apply but keep in Backlog.
    await app.inject({
      method: 'POST',
      url: '/api/v1/orders/run-1/approve',
      payload: { order: ['a', 'b', 'c'], release: false },
    });
    expect(source.approveOrder).toHaveBeenCalledWith('run-1', ['a', 'b', 'c'], false);
    await app.close();
  });

  it('serves Claude usage limits', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const res = await app.inject({ method: 'GET', url: '/api/v1/usage-limits' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.available).toBe(true);
    expect(body.fiveHour.utilization).toBe(18);
    expect(body.sevenDay.utilization).toBe(74);
    expect(source.getUsageLimits).toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: '/api/v1/usage-limits' })).statusCode).toBe(
      405,
    );
    await app.close();
  });

  it('lists projects and switches the active one', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const list = await app.inject({ method: 'GET', url: '/api/v1/projects' });
    expect(list.statusCode).toBe(200);
    expect(list.json().active_project_id).toBe('p1');
    expect(list.json().projects[0].name).toBe('Alpha');

    const sw = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/switch',
      payload: { projectId: 'p2' },
    });
    expect(sw.statusCode).toBe(200);
    expect(sw.json().switched).toBe(true);
    expect(source.switchProject).toHaveBeenCalledWith('p2');

    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/switch',
      payload: {},
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it('closes the active project', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const res = await app.inject({ method: 'POST', url: '/api/v1/projects/close' });
    expect(res.statusCode).toBe(200);
    expect(res.json().closed).toBe(true);
    expect(source.closeProject).toHaveBeenCalledOnce();
    await app.close();
  });

  it('creates a project and validates required fields', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { name: 'Beta', identifier: 'BET', repo: '~/code/beta' },
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().project_id).toBe('p2');
    expect(source.createProject).toHaveBeenCalledWith({
      name: 'Beta',
      identifier: 'BET',
      repo: '~/code/beta',
    });
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { name: 'Beta' },
    });
    expect(missing.statusCode).toBe(400);
    await app.close();
  });

  it('reads and updates settings', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const get = await app.inject({ method: 'GET', url: '/api/v1/settings' });
    expect(get.statusCode).toBe(200);
    expect(get.json().agent.backend).toBe('claude-sdk');

    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings',
      payload: { agent: { max_concurrent_agents: 8 }, polling: { interval_ms: 10_000 } },
    });
    expect(patch.statusCode).toBe(200);
    expect(source.updateSettings).toHaveBeenCalledWith({
      agent: { max_concurrent_agents: 8 },
      polling: { interval_ms: 10_000 },
    });

    const empty = await app.inject({ method: 'PATCH', url: '/api/v1/settings', payload: {} });
    expect(empty.statusCode).toBe(400);
    await app.close();
  });

  it('terminates a session and all sessions', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const one = await app.inject({ method: 'POST', url: '/api/v1/sessions/r1/terminate' });
    expect(one.json().terminated).toBe(true);
    expect(source.terminate).toHaveBeenCalledWith('r1');
    const all = await app.inject({ method: 'POST', url: '/api/v1/sessions/terminate-all' });
    expect(all.json().terminated).toBe(2);
    await app.close();
  });

  it('deletes an issue', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/issues/i1' });
    expect(res.statusCode).toBe(200);
    expect(res.json().deleted).toBe(true);
    expect(source.deleteIssue).toHaveBeenCalledWith('i1');
    await app.close();
  });

  it('adds and removes an attachment on an issue', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const { headers, payload } = multipart({ file: { name: 'shot.png', content: 'bytes' } });
    const add = await app.inject({
      method: 'POST',
      url: '/api/v1/issues/i1/attachments',
      headers,
      payload,
    });
    expect(add.statusCode).toBe(201);
    expect(source.addAttachment).toHaveBeenCalledOnce();
    const addArg = (source.addAttachment as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(addArg[0]).toBe('i1');
    expect(addArg[1].filename).toBe('shot.png');

    const noFile = await app.inject({ method: 'POST', url: '/api/v1/issues/i1/attachments' });
    expect(noFile.statusCode).toBe(400);

    const rm = await app.inject({
      method: 'DELETE',
      url: '/api/v1/issues/i1/attachments',
      payload: { url: '/api/v1/uploads/p1/u/x.png' },
    });
    expect(rm.statusCode).toBe(200);
    expect(rm.json().removed).toBe(true);
    expect(source.removeAttachment).toHaveBeenCalledWith('i1', '/api/v1/uploads/p1/u/x.png');

    const rmBad = await app.inject({
      method: 'DELETE',
      url: '/api/v1/issues/i1/attachments',
      payload: {},
    });
    expect(rmBad.statusCode).toBe(400);
    await app.close();
  });

  it('updates and removes a project', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const upd = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/p1',
      payload: { name: 'Alpha renamed', repo: '~/code/alpha2' },
    });
    expect(upd.statusCode).toBe(200);
    expect(source.updateProject).toHaveBeenCalledWith('p1', {
      name: 'Alpha renamed',
      repo: '~/code/alpha2',
    });

    const emptyUpd = await app.inject({ method: 'PATCH', url: '/api/v1/projects/p1', payload: {} });
    expect(emptyUpd.statusCode).toBe(400);

    const rm = await app.inject({ method: 'DELETE', url: '/api/v1/projects/p2' });
    expect(rm.statusCode).toBe(200);
    expect(rm.json().removed).toBe(true);
    expect(source.removeProject).toHaveBeenCalledWith('p2');
    await app.close();
  });

  it('forwards dev_server through the project update route (set + clear)', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    // A dev-server-only edit must NOT be rejected as empty_patch and must reach the source.
    const set = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/p1',
      payload: { dev_server: { start: 'npm run dev', url: 'http://localhost:5173' } },
    });
    expect(set.statusCode).toBe(200);
    expect(source.updateProject).toHaveBeenCalledWith('p1', {
      dev_server: { start: 'npm run dev', url: 'http://localhost:5173' },
    });
    // null clears the configured dev server.
    const clear = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/p1',
      payload: { dev_server: null },
    });
    expect(clear.statusCode).toBe(200);
    expect(source.updateProject).toHaveBeenLastCalledWith('p1', { dev_server: null });
    await app.close();
  });

  it('forwards dev_server when creating a project', async () => {
    const source = fakeSource();
    const app = createDashboardServer(source);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: {
        name: 'Beta',
        identifier: 'BET',
        repo: '~/code/beta',
        dev_server: { start: 'pnpm dev', url: 'http://localhost:3000' },
      },
    });
    expect(res.statusCode).toBe(201);
    expect(source.createProject).toHaveBeenCalledWith({
      name: 'Beta',
      identifier: 'BET',
      repo: '~/code/beta',
      dev_server: { start: 'pnpm dev', url: 'http://localhost:3000' },
    });
    await app.close();
  });
});
