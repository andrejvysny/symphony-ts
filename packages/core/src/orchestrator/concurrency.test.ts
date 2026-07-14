import type {
  AgentEvent,
  CodingAgentBackend,
  OrderToolDeps,
  PlanToolDeps,
  RunOptions,
  RunResult,
} from '@symphony/agent-backends';
import { MemoryTracker } from '@symphony/tracker';
import type { NormalizedIssue } from '@symphony/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PromptBuilder } from '../prompt/builder.js';
import { FakeWorkspaceManager, makeIssue, testConfig } from '../test-support.js';
import { Orchestrator } from './orchestrator.js';

/**
 * One backend serving BOTH implementation runs and read-only plan/order runs (distinguished by
 * `permissionMode`). Implementation runs block on `implReleasers` (holding a slot like the shared
 * GatedBackend); plan/order runs block on `planReleasers`, then submit so the run ends `ready`.
 */
class ComboBackend implements CodingAgentBackend {
  readonly kind = 'claude-sdk';
  private implReleasers: Array<() => void> = [];
  private planReleasers: Array<() => void> = [];
  planDeps: (id: string) => PlanToolDeps | undefined = () => undefined;
  orderDeps: (id: string) => OrderToolDeps | undefined = () => undefined;

  releaseImpl(): void {
    const rs = this.implReleasers;
    this.implReleasers = [];
    for (const r of rs) r();
  }
  releasePlans(): void {
    const rs = this.planReleasers;
    this.planReleasers = [];
    for (const r of rs) r();
  }

  private gate(list: Array<() => void>, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener('abort', () => resolve(), { once: true });
      list.push(resolve);
    });
  }

  async *run(opts: RunOptions): AsyncGenerator<AgentEvent, RunResult, void> {
    const at = new Date(0).toISOString();
    const sessionId = opts.resumeSessionId ?? 'sess';
    yield { type: 'session_started', sessionId, at };
    yield { type: 'tool_use', toolName: 'Read', toolUseId: 'r1', input: {}, at };
    if (opts.permissionMode === 'plan') {
      await this.gate(this.planReleasers, opts.signal);
      const pd = opts.issueRef ? this.planDeps(opts.issueRef.id) : undefined;
      const od = opts.issueRef ? this.orderDeps(opts.issueRef.id) : undefined;
      try {
        if (pd) await pd.submitPlan('# plan');
        else if (od)
          await od.submitOrder({
            order: ['b', 'c'],
            tickets: [
              { id: 'b', blockedBy: [], rationale: 'x' },
              { id: 'c', blockedBy: ['b'], rationale: 'y' },
            ],
            summary: 's',
          });
      } catch {
        /* aborted on submit */
      }
    } else {
      await this.gate(this.implReleasers, opts.signal);
    }
    const result: RunResult = {
      status: 'success',
      sessionId,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    yield { type: 'result', result, at };
    return result;
  }
}

async function flush(o: Orchestrator): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 3));
    await o.settle();
  }
}

async function until(pred: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await pred()) return;
    if (Date.now() - start > timeoutMs) throw new Error('until() timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function makeC(
  backend: ComboBackend,
  opts: {
    mode: 'single_dir' | 'worktree';
    maxAgents: number;
    maxPlans: number;
    issues: NormalizedIssue[];
  },
): { orch: Orchestrator; tracker: MemoryTracker } {
  const config = testConfig({
    agent: {
      max_turns: 1,
      stall_timeout_ms: 0,
      max_continuations: 50,
      max_concurrent_agents: opts.maxAgents,
      max_concurrent_plans: opts.maxPlans,
    },
    workspace: { mode: opts.mode, repo: '/tmp/fake-repo' },
    tracker: {
      kind: 'memory',
      active_states: ['Todo', 'In Progress'],
      terminal_states: ['Done'],
    },
  });
  config.tracker.backlog_state = 'Backlog';
  const tracker = new MemoryTracker({
    issues: opts.issues,
    activeStates: config.tracker.active_states,
    terminalStates: config.tracker.terminal_states,
  });
  const orch = new Orchestrator({
    tracker,
    backend,
    workspaceManager: new FakeWorkspaceManager(),
    config,
    promptBuilder: new PromptBuilder('do {{ issue.identifier }}'),
    now: () => 0,
  });
  backend.planDeps = (id) => orch.planRunDepsForTest(id);
  backend.orderDeps = (id) => orch.orderRunDepsForTest(id);
  return { orch, tracker };
}

describe('plan/impl concurrency budgets', () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.useRealTimers());

  it('single_dir: a running implementation blocks a plan request → it queues', async () => {
    const backend = new ComboBackend();
    const { orch } = makeC(backend, {
      mode: 'single_dir',
      maxAgents: 1,
      maxPlans: 3,
      issues: [makeIssue({ id: 'a', state: 'Todo' }), makeIssue({ id: 'p1', state: 'Backlog' })],
    });

    await orch.runOnce();
    await flush(orch);
    expect(orch.snapshot().counts.running).toBe(1); // impl holds the single dir

    const r = await orch.startPlan('p1');
    expect(r).toEqual({ started: true, queued: true });
    expect(orch.planRunDepsForTest('p1')).toBeUndefined(); // not dispatched
    expect((await orch.getPlan('p1'))?.status).toBe('queued');
    await orch.stop();
  });

  it('single_dir: a running plan blocks impl dispatch; impl resumes once the plan finishes', async () => {
    const backend = new ComboBackend();
    const { orch } = makeC(backend, {
      mode: 'single_dir',
      maxAgents: 1,
      maxPlans: 1,
      issues: [makeIssue({ id: 'a', state: 'Todo' }), makeIssue({ id: 'p1', state: 'Backlog' })],
    });

    const r = await orch.startPlan('p1');
    expect(r.queued).toBe(false);
    await until(() => orch.planRunDepsForTest('p1') !== undefined);

    // While the plan runs, a poll must NOT dispatch the active impl ticket (single_dir exclusivity).
    await orch.runOnce();
    await flush(orch);
    expect(orch.snapshot().counts.running).toBe(0);

    // Finish the plan → slot frees → the next poll dispatches the impl.
    backend.releasePlans();
    await until(async () => (await orch.getPlan('p1'))?.status === 'ready');
    await orch.runOnce();
    await flush(orch);
    expect(orch.snapshot().counts.running).toBe(1);
    await orch.stop();
  });

  it('single_dir: plan runs cap at max_concurrent_plans; excess queue and drain as slots free', async () => {
    const backend = new ComboBackend();
    const { orch } = makeC(backend, {
      mode: 'single_dir',
      maxAgents: 1,
      maxPlans: 1,
      issues: [
        makeIssue({ id: 'p1', state: 'Backlog' }),
        makeIssue({ id: 'p2', state: 'Backlog' }),
      ],
    });

    const r1 = await orch.startPlan('p1');
    expect(r1.queued).toBe(false);
    await until(() => orch.planRunDepsForTest('p1') !== undefined);

    const r2 = await orch.startPlan('p2'); // pool full (cap 1) → queued
    expect(r2.queued).toBe(true);
    expect(orch.planRunDepsForTest('p2')).toBeUndefined();
    expect((await orch.getPlan('p2'))?.status).toBe('queued');

    // Finish p1 → its exit + the next poll drain p2 into the freed plan slot.
    backend.releasePlans();
    await until(async () => (await orch.getPlan('p1'))?.status === 'ready');
    await orch.runOnce();
    await until(() => orch.planRunDepsForTest('p2') !== undefined);
    expect((await orch.getPlan('p2'))?.status).toBe('planning');
    await orch.stop();
  });

  it('worktree: the plan pool is independent of the impl pool and each caps separately', async () => {
    const backend = new ComboBackend();
    const { orch } = makeC(backend, {
      mode: 'worktree',
      maxAgents: 1,
      maxPlans: 2,
      issues: [
        makeIssue({ id: 'a', state: 'Todo' }),
        makeIssue({ id: 'p1', state: 'Backlog' }),
        makeIssue({ id: 'p2', state: 'Backlog' }),
        makeIssue({ id: 'p3', state: 'Backlog' }),
      ],
    });

    await orch.runOnce();
    await flush(orch);
    expect(orch.snapshot().counts.running).toBe(1); // impl pool (cap 1) busy

    // Plans dispatch concurrently with the impl (independent pool), up to the plan cap of 2.
    expect((await orch.startPlan('p1')).queued).toBe(false);
    expect((await orch.startPlan('p2')).queued).toBe(false);
    await until(
      () =>
        orch.planRunDepsForTest('p1') !== undefined && orch.planRunDepsForTest('p2') !== undefined,
    );
    const r3 = await orch.startPlan('p3'); // plan pool full → queued (impl still running)
    expect(r3.queued).toBe(true);
    expect(orch.snapshot().counts.running).toBe(1);
    await orch.stop();
  });

  it('single_dir: order/sequence runs share the read-only plan pool', async () => {
    const backend = new ComboBackend();
    const { orch } = makeC(backend, {
      mode: 'single_dir',
      maxAgents: 1,
      maxPlans: 1,
      issues: [
        makeIssue({ id: 'p1', state: 'Backlog' }),
        makeIssue({ id: 'b', state: 'Backlog' }),
        makeIssue({ id: 'c', state: 'Backlog' }),
      ],
    });

    expect((await orch.startPlan('p1')).queued).toBe(false);
    await until(() => orch.planRunDepsForTest('p1') !== undefined);

    // The single plan slot is taken by the plan run → an order request queues behind it.
    const o = await orch.startOrder(['b', 'c']);
    expect(o.started).toBe(true);
    expect(o.queued).toBe(true);
    expect(orch.orderRunDepsForTest(o.runId!)).toBeUndefined();
    expect((await orch.getOrder(o.runId!))?.status).toBe('queued');
    await orch.stop();
  });

  it('cancelPlan removes a queued plan from the queue', async () => {
    const backend = new ComboBackend();
    const { orch } = makeC(backend, {
      mode: 'single_dir',
      maxAgents: 1,
      maxPlans: 1,
      issues: [
        makeIssue({ id: 'p1', state: 'Backlog' }),
        makeIssue({ id: 'p2', state: 'Backlog' }),
      ],
    });

    await orch.startPlan('p1');
    await until(() => orch.planRunDepsForTest('p1') !== undefined);
    expect((await orch.startPlan('p2')).queued).toBe(true);

    const c = await orch.cancelPlan('p2');
    expect(c.cancelled).toBe(true);
    expect((await orch.getPlan('p2'))?.status).not.toBe('queued');

    // Dequeued: freeing the plan slot must NOT dispatch p2.
    backend.releasePlans();
    await until(async () => (await orch.getPlan('p1'))?.status === 'ready');
    await orch.runOnce();
    await flush(orch);
    expect(orch.planRunDepsForTest('p2')).toBeUndefined();
    await orch.stop();
  });
});
