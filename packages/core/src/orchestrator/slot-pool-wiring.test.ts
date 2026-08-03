import type {
  AgentEvent,
  CodingAgentBackend,
  RunOptions,
  RunResult,
} from '@symphony/agent-backends';
import { MemoryTracker } from '@symphony/tracker';
import type { NormalizedIssue } from '@symphony/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSlotBudget, type SlotBudget } from '../host/slot-pool.js';
import { PromptBuilder } from '../prompt/builder.js';
import {
  FakeWorkspaceManager,
  GatedBackend,
  MockBackend,
  makeIssue,
  testConfig,
} from '../test-support.js';
import { Orchestrator } from './orchestrator.js';

/**
 * Wiring tests for the shared {@link SlotBudget}: N orchestrators (one per project) admitting runs
 * against ONE process-global budget. Each instance keeps its own tracker/backend/state, so the only
 * thing coupling them is the pool — which is exactly what these assertions pin down.
 *
 * All of them drive polls explicitly (`runOnce`) instead of `start()`, so nothing depends on timer
 * interleaving between the two instances; `start()` would also fire the real agent-binary probe.
 */

/** A plan-mode backend whose run blocks until released — holds a read-only pool slot open. */
class PlanGateBackend implements CodingAgentBackend {
  readonly kind = 'claude-sdk';
  private releasers: Array<() => void> = [];

  releaseAll(): void {
    const rs = this.releasers;
    this.releasers = [];
    for (const r of rs) r();
  }

  async *run(opts: RunOptions): AsyncGenerator<AgentEvent, RunResult, void> {
    const at = new Date(0).toISOString();
    yield { type: 'session_started', sessionId: 'p', at };
    await new Promise<void>((resolve) => {
      if (opts.signal?.aborted) return resolve();
      opts.signal?.addEventListener('abort', () => resolve(), { once: true });
      this.releasers.push(resolve);
    });
    const result: RunResult = {
      status: 'success',
      sessionId: 'p',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    yield { type: 'result', result, at };
    return result;
  }
}

/**
 * Hands out FROZEN candidates, so the orchestrator's in-place `entry.issue.state = ...` on pickup
 * throws — i.e. a dispatch that fails AFTER it took a global slot but BEFORE its worker launched.
 */
class FrozenCandidateTracker extends MemoryTracker {
  override async fetchCandidateIssues(): Promise<NormalizedIssue[]> {
    const issues = await super.fetchCandidateIssues();
    for (const issue of issues) Object.freeze(issue);
    return issues;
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

/**
 * One project orchestrator wired to the shared budget. `max_concurrent_agents` stays at its (high)
 * default so the SHARED pool — not the per-project clamp — is the binding constraint.
 */
function makeOrch(opts: {
  backend: CodingAgentBackend;
  projectId: string;
  slots: SlotBudget;
  issues?: NormalizedIssue[];
  tracker?: MemoryTracker;
}): { orch: Orchestrator; tracker: MemoryTracker } {
  const config = testConfig({
    agent: { max_turns: 1, stall_timeout_ms: 0, max_continuations: 50 },
    workspace: { mode: 'worktree', repo: '/tmp/fake-repo' },
    tracker: {
      kind: 'memory',
      active_states: ['Todo', 'In Progress'],
      terminal_states: ['Done'],
    },
  });
  config.tracker.backlog_state = 'Backlog';
  const tracker =
    opts.tracker ??
    new MemoryTracker({
      issues: opts.issues ?? [],
      activeStates: config.tracker.active_states,
      terminalStates: config.tracker.terminal_states,
    });
  const orch = new Orchestrator({
    tracker,
    backend: opts.backend,
    workspaceManager: new FakeWorkspaceManager(),
    config,
    promptBuilder: new PromptBuilder('do {{ issue.identifier }}'),
    slots: opts.slots,
    projectId: opts.projectId,
    now: () => 0,
  });
  // The host owns registration when it injects a budget; do what the host will do.
  opts.slots.impl.register(opts.projectId, orch.slotMember());
  opts.slots.plan.register(opts.projectId, orch.slotMember());
  return { orch, tracker };
}

const threeIssues = (prefix: string): NormalizedIssue[] => [
  makeIssue({ id: `${prefix}1`, state: 'Todo' }),
  makeIssue({ id: `${prefix}2`, state: 'Todo' }),
  makeIssue({ id: `${prefix}3`, state: 'Todo' }),
];

describe('shared SlotBudget wiring', () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.useRealTimers());

  it('two orchestrators sharing one budget never exceed the global impl cap', async () => {
    const budget = createSlotBudget({ impl: 2, plan: 2 });
    const gatedA = new GatedBackend();
    const gatedB = new GatedBackend();
    const a = makeOrch({
      backend: gatedA,
      projectId: 'A',
      slots: budget,
      issues: threeIssues('a'),
    });
    const b = makeOrch({
      backend: gatedB,
      projectId: 'B',
      slots: budget,
      issues: threeIssues('b'),
    });

    await a.orch.runOnce();
    await flush(a.orch);
    await b.orch.runOnce();
    await flush(b.orch);

    // Both projects have candidates to spare, so only the shared cap can be holding them back.
    expect(await a.tracker.fetchCandidateIssues()).toHaveLength(3);
    expect(await b.tracker.fetchCandidateIssues()).toHaveLength(3);
    expect(gatedA.running + gatedB.running).toBe(2);
    expect(a.orch.snapshot().counts.running + b.orch.snapshot().counts.running).toBe(2);
    expect(budget.impl.inUse()).toBe(2);

    // Re-polling either side must not over-commit the exhausted pool.
    await a.orch.runOnce();
    await flush(a.orch);
    await b.orch.runOnce();
    await flush(b.orch);
    expect(gatedA.running + gatedB.running).toBe(2);
    expect(budget.impl.inUse()).toBe(2);

    await a.orch.stop();
    await b.orch.stop();
  });

  it('a freed slot hands off to the starved project instead of the releaser taking it back', async () => {
    const budget = createSlotBudget({ impl: 2, plan: 2 });
    const gatedA = new GatedBackend();
    const gatedB = new GatedBackend();
    const a = makeOrch({
      backend: gatedA,
      projectId: 'A',
      slots: budget,
      issues: threeIssues('a'),
    });
    const b = makeOrch({
      backend: gatedB,
      projectId: 'B',
      slots: budget,
      issues: threeIssues('b'),
    });

    // A polls first and saturates the pool; B polls, gets nothing, and registers its demand.
    await a.orch.runOnce();
    await flush(a.orch);
    await b.orch.runOnce();
    await flush(b.orch);
    expect(a.orch.snapshot().counts.running).toBe(2);
    expect(b.orch.snapshot().counts.running).toBe(0);

    // One of A's runs ends → exactly one slot frees, with A still holding the other.
    await a.orch.terminate('a1');
    await flush(a.orch);
    expect(budget.impl.inUse()).toBe(1);

    // A polls again FIRST (it still has an undispatched ticket) and must not take the slot back:
    // B is starved and demanding, so the pool reserves the free slot for it.
    await a.orch.runOnce();
    await flush(a.orch);
    expect(a.orch.snapshot().counts.running).toBe(1);
    expect(budget.impl.inUse()).toBe(1);

    await b.orch.runOnce();
    await flush(b.orch);
    expect(b.orch.snapshot().counts.running).toBe(1);
    expect(gatedA.running + gatedB.running).toBe(2);
    expect(budget.impl.inUse()).toBe(2);

    await a.orch.stop();
    await b.orch.stop();
  });

  it('the read-only plan pool is shared too: the second project queues behind the first', async () => {
    const budget = createSlotBudget({ impl: 2, plan: 1 });
    const planA = new PlanGateBackend();
    const planB = new PlanGateBackend();
    const a = makeOrch({
      backend: planA,
      projectId: 'A',
      slots: budget,
      issues: [makeIssue({ id: 'pa', state: 'Backlog' })],
    });
    const b = makeOrch({
      backend: planB,
      projectId: 'B',
      slots: budget,
      issues: [makeIssue({ id: 'pb', state: 'Backlog' })],
    });

    expect((await a.orch.startPlan('pa')).queued).toBe(false);
    await until(() => a.orch.planRunDepsForTest('pa') !== undefined);
    expect(budget.plan.inUse()).toBe(1);

    // The single global plan slot is taken by ANOTHER project → B parks its request.
    expect(await b.orch.startPlan('pb')).toEqual({ started: true, queued: true });
    expect(b.orch.planRunDepsForTest('pb')).toBeUndefined();
    expect((await b.orch.getPlan('pb'))?.status).toBe('queued');

    // A's run ends → the shared slot frees → B's next poll drains its queue into it.
    planA.releaseAll();
    await until(async () => (await a.orch.getPlan('pa'))?.status !== 'planning');
    await flush(a.orch);
    expect(budget.plan.inUse()).toBe(0);

    await b.orch.runOnce();
    await until(() => b.orch.planRunDepsForTest('pb') !== undefined);
    expect(budget.plan.inUse()).toBe(1);

    await a.orch.stop();
    await b.orch.stop();
  });

  it('runs that complete return every slot: nothing leaks across instances', async () => {
    const budget = createSlotBudget({ impl: 2, plan: 2 });
    const mockA = new MockBackend([{ status: 'success' }]);
    const mockB = new MockBackend([{ status: 'success' }]);
    const a = makeOrch({ backend: mockA, projectId: 'A', slots: budget, issues: threeIssues('a') });
    const b = makeOrch({ backend: mockB, projectId: 'B', slots: budget, issues: threeIssues('b') });

    for (let i = 0; i < 3; i++) {
      await a.orch.runOnce();
      await flush(a.orch);
      await b.orch.runOnce();
      await flush(b.orch);
    }

    expect(mockA.calls.length).toBe(3);
    expect(mockB.calls.length).toBe(3);
    expect(a.orch.snapshot().counts.running).toBe(0);
    expect(b.orch.snapshot().counts.running).toBe(0);
    expect(budget.impl.inUse()).toBe(0);
    expect(budget.impl.stats().byProject).toEqual({});

    await a.orch.stop();
    await b.orch.stop();
  });

  it('a dispatch that throws after taking a slot gives it back', async () => {
    const budget = createSlotBudget({ impl: 2, plan: 2 });
    const tracker = new FrozenCandidateTracker({
      issues: [makeIssue({ id: 'f1', state: 'Todo' })],
      activeStates: ['Todo', 'In Progress'],
      terminalStates: ['Done'],
    });
    const backend = new MockBackend([{ status: 'success' }]);
    const f = makeOrch({ backend, projectId: 'F', slots: budget, tracker });

    await expect(f.orch.runOnce()).rejects.toThrow();
    await flush(f.orch);

    expect(backend.calls.length).toBe(0); // never got as far as launching a worker
    expect(f.orch.snapshot().counts.running).toBe(0);
    expect(budget.impl.inUse()).toBe(0);
    expect(budget.impl.stats().byProject).toEqual({});

    await f.orch.stop();
  });
});
