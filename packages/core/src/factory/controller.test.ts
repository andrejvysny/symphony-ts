import type {
  AgentEvent,
  AuditSubmission,
  CodingAgentBackend,
  RunOptions,
  RunResult,
  VerdictSubmission,
} from '@symphony/agent-backends';
import type { FactoryPlan, FactoryRun, FactoryTicketPlan } from '@symphony/shared';
import { MemoryTracker } from '@symphony/tracker';
import { describe, expect, it } from 'vitest';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { FakeWorkspaceManager, testConfig } from '../test-support.js';

const REVIEW = 'Human Review';

const ticket = (key: string, over: Partial<FactoryTicketPlan> = {}): FactoryTicketPlan => ({
  key,
  title: `Build ${key}`,
  description: `Make ${key}`,
  acceptance: [`${key} works`],
  requirementIds: ['R1'],
  blockedBy: [],
  complexity: 'standard',
  ...over,
});
const plan = (tickets: FactoryTicketPlan[]): FactoryPlan => ({
  summary: 'plan',
  requirements: [{ id: 'R1', text: 'It works' }],
  outOfScope: [],
  assumptions: [],
  tickets,
});
const verdict = (met: boolean, note = 'observed'): VerdictSubmission => ({
  criteria: [{ criterion: 1, met, evidence: note }],
  blockingIssues: [],
  summary: met ? 'good' : 'bad',
});
const audit = (met: boolean, followUps: FactoryTicketPlan[] = []): AuditSubmission => ({
  requirements: [{ requirementId: 'R1', status: met ? 'met' : 'unmet', evidence: 'ran it' }],
  followUps,
  summary: '',
});

type Failure = Partial<RunResult> & { status: 'error_execution' };
interface Script {
  plan?: FactoryPlan | Failure;
  /** Verdict per ticket title and attempt; default: pass. */
  verify?: (title: string, nth: number) => VerdictSubmission | Failure | 'silent';
  audit?: (nth: number) => AuditSubmission | Failure;
  /** Called while an implementer runs. Default: just parks the ticket for review. */
  implement?: (opts: RunOptions) => Promise<void> | void;
}

function setup(script: Script, over: Record<string, unknown> = {}) {
  const config = testConfig({
    ...over,
    agent: { max_turns: 1, ...((over['agent'] as object) ?? {}) },
  });
  const raw = config as unknown as { factory: Record<string, unknown> };
  Object.assign(raw.factory, over['factory'] ?? {});
  const tracker = new MemoryTracker({
    activeStates: config.tracker.active_states,
    terminalStates: config.tracker.terminal_states,
  });
  const wm = new FakeWorkspaceManager();
  const calls: RunOptions[] = [];
  const counts = new Map<string, number>();
  let clock = Date.UTC(2030, 0, 1);

  const backend: CodingAgentBackend = {
    kind: 'claude-sdk',
    async *run(opts): AsyncGenerator<AgentEvent, RunResult, void> {
      calls.push(opts);
      const at = new Date(clock).toISOString();
      const ref = opts.issueRef!;
      yield { type: 'session_started', sessionId: 's', at };
      const nth = (counts.get(ref.id) ?? 0) + 1;
      counts.set(ref.id, nth);
      const tool = orchestrator.factory.stageToolForTest(ref.id);
      let failure: Failure | undefined;
      const submit = async (s: unknown): Promise<void> => {
        if (s === 'silent') return;
        if ((s as Failure).status === 'error_execution') {
          failure = s as Failure;
          return;
        }
        const r = await tool!.submit(s as never);
        if (!r.ok) throw new Error(r.text);
      };
      if (tool?.stage === 'plan') await submit(script.plan ?? plan([ticket('a')]));
      else if (tool?.stage === 'verify')
        await submit(script.verify?.(ref.title, nth) ?? verdict(true));
      else if (tool?.stage === 'audit') await submit(script.audit?.(nth) ?? audit(true));
      else {
        await script.implement?.(opts);
        await tracker.updateIssueState(ref.id, REVIEW);
      }
      yield {
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        costUsd: 1,
        absolute: true,
        at,
      };
      const result: RunResult = {
        status: 'success',
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        ...failure,
      };
      yield { type: 'result', result, at };
      return result;
    },
  };
  const make = () =>
    new Orchestrator({ tracker, backend, workspaceManager: wm, config, now: () => clock });
  let orchestrator = make();

  /** Poll until `done`, advancing the injected clock so backoffs elapse. */
  const drive = async (done: () => boolean | Promise<boolean>, max = 80): Promise<void> => {
    for (let i = 0; i < max; i++) {
      await orchestrator.runOnce();
      await new Promise((r) => setTimeout(r, 2));
      // The verification command is a real process, while the clock below is not: let it finish.
      const patience = Date.now() + 10_000;
      while (orchestrator.factory.stageCount() > 0 && Date.now() < patience)
        await new Promise((r) => setTimeout(r, 2));
      await orchestrator.settle();
      if (await done()) return;
      clock += 60_000;
    }
    throw new Error(`not reached; run: ${JSON.stringify(orchestrator.factory.list()[0])}`);
  };
  const start = async (autoApprove = true): Promise<string> => {
    const r = await orchestrator.factory.start({ spec: '# Spec', specName: 's.md', autoApprove });
    if (!r.ok) throw new Error(r.error);
    return r.run.runId;
  };
  return {
    tracker,
    wm,
    calls,
    config,
    drive,
    start,
    orch: () => orchestrator,
    restart: () => (orchestrator = make()),
    run: (): FactoryRun => orchestrator.factory.list()[0]!,
    status: (s: FactoryRun['status']) => () => orchestrator.factory.list()[0]?.status === s,
    byTitle: async (t: string) => (await tracker.fetchAllIssues()).find((i) => i.title === t)!,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
  };
}

describe('FactoryController', () => {
  it('drives a spec through plan, implementation, verification, merge and audit', async () => {
    const t = setup({ plan: plan([ticket('b', { blockedBy: ['a'] }), ticket('a')]) });
    await t.start();
    await t.drive(t.status('completed'));

    const a = await t.byTitle('Build a');
    const b = await t.byTitle('Build b');
    expect([a.state, b.state]).toEqual(['Done', 'Done']);
    // The dependency held: b was implemented only after a had been merged.
    expect(t.wm.integrated.indexOf(a.id)).toBeLessThan(t.wm.integrated.indexOf(b.id));
    const order = t.calls.map((c) => c.issueRef!.id);
    expect(order.indexOf(b.id)).toBeGreaterThan(order.indexOf(`factory:verify:${a.id}`));
    expect(a.description).toContain('a works');
    expect(t.run().deliveredBranch).toMatch(/^symphony\/factory-/);
    // planner + 2 verifiers + auditor; the tickets carry their own spend
    expect(t.run().usage?.costUsd).toBe(4);
  });

  it('never lets a judge edit, and gives the planner a read-only session', async () => {
    const t = setup({});
    await t.start();
    await t.drive(t.status('completed'));
    const stages = t.calls.filter((c) => c.issueRef!.id.startsWith('factory:'));
    expect(stages.map((c) => c.permissionMode)).toEqual([
      'plan',
      'bypassPermissions',
      'bypassPermissions',
    ]);
    for (const s of stages)
      expect(s.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write']));
  });

  it('starts nothing before the operator approves the plan', async () => {
    const t = setup({});
    const id = await t.start(false);
    await t.drive(t.status('awaiting_approval'));
    await t.orch().runOnce();
    expect(await t.tracker.fetchAllIssues()).toEqual([]);
    expect((await t.orch().factory.approve(id)).ok).toBe(true);
    await t.drive(t.status('completed'));
    expect((await t.orch().factory.approve(id)).ok).toBe(false);
  });

  it('sends rejected work back with the findings, then merges the fixed version', async () => {
    const t = setup({ verify: (_t, nth) => verdict(nth > 1, 'crashes on empty input') });
    await t.start();
    await t.drive(t.status('completed'));
    const a = await t.byTitle('Build a');
    const prompts = t.calls.filter((c) => c.issueRef!.id === a.id).map((c) => c.prompt);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain('crashes on empty input');
    expect(prompts[1]).toContain('crashes on empty input');
    expect(t.wm.integrated.filter((i) => i === a.id).length).toBeGreaterThan(0);
  });

  it('holds a ticket that keeps failing, blocks its dependents, and says so', async () => {
    const t = setup(
      {
        plan: plan([ticket('a'), ticket('b', { blockedBy: ['a'] })]),
        verify: () => verdict(false),
      },
      { factory: { max_rework_rounds: 1 } },
    );
    await t.start();
    await t.drive(() => t.run().attention !== undefined);
    const a = await t.byTitle('Build a');
    expect(a.held?.kind).toBe('blocked');
    expect(a.state).toBe('In Progress');
    expect(t.run().attention).toContain('still rejected after 1 rework rounds');
    expect((await t.byTitle('Build b')).state).toBe('Todo');
    expect(t.wm.integrated).toEqual([]);
    expect(t.run().status).toBe('running');
    expect((await t.orch().factory.detail(t.run().runId))!.stuck).toBe(true);
    // Releasing it gives the implementer another go.
    const before = t.calls.filter((c) => c.issueRef!.id === a.id).length;
    await t.orch().unblock(a.id);
    expect((await t.orch().factory.detail(t.run().runId))!.stuck).toBe(false);
    await t.drive(() => t.calls.filter((c) => c.issueRef!.id === a.id).length > before);
  });

  it('turns a merge conflict into rework instead of merging or stopping', async () => {
    const t = setup({});
    await t.start();
    await t.drive(async () => (await t.tracker.fetchAllIssues()).length === 1);
    const a = await t.byTitle('Build a');
    t.wm.baseConflicts.set(a.id, 'conflicts with "main" in x.ts');
    await t.drive(t.status('completed'));
    const prompts = t.calls.filter((c) => c.issueRef!.id === a.id).map((c) => c.prompt);
    expect(prompts[1]).toContain('conflicts with "main" in x.ts');
  });

  it('merges nothing the verification command rejects, whatever the agents say', async () => {
    const t = setup({}, { factory: { verify_command: 'echo boom; exit 3', max_rework_rounds: 0 } });
    t.wm.createForIssue = async (i) => {
      t.wm.created.push(i.id);
      return { path: '/tmp', branch: 'x', created: true };
    };
    await t.start();
    await t.drive(() => t.run().attention !== undefined);
    expect(t.wm.integrated).toEqual([]);
    expect(t.calls.some((c) => c.issueRef!.id.startsWith('factory:verify'))).toBe(false);
    expect((await t.byTitle('Build a')).factory?.findings).toContain('boom');
  });

  it('repeats the gate, not the verdict, when the base moved during verification', async () => {
    const t = setup({}, { factory: { verify_command: 'true' } });
    t.wm.createForIssue = async () => ({ path: '/tmp', branch: 'x', created: true });
    t.wm.createReview = async () => ({ path: '/tmp', branch: 'x', created: true });
    t.wm.behindBase = 1;
    await t.start();
    await t.drive(t.status('completed'));
    expect(t.wm.behindBase).toBe(0);
    expect(t.calls.filter((c) => c.issueRef!.id.startsWith('factory:verify'))).toHaveLength(1);
  });

  it('closes gaps the audit finds with new tickets, a bounded number of times', async () => {
    const t = setup(
      { audit: (nth) => audit(false, [ticket(`gap${nth}`)]) },
      { factory: { max_audit_rounds: 1 } },
    );
    const id = await t.start();
    await t.drive(t.status('needs_attention'));
    expect((await t.tracker.fetchAllIssues()).map((i) => i.title)).toEqual([
      'Build a',
      'Build gap1',
    ]);
    expect(t.run().audits).toHaveLength(2);
    expect(t.run().attention).toContain('R1');
    expect(t.wm.delivered).toEqual([]);
    // Resuming grants a fresh allowance.
    expect((await t.orch().factory.resume(id)).ok).toBe(true);
    await t.drive(() => t.run().audits.length === 4 && t.run().status === 'needs_attention');
  });

  it('waits for a usage limit to reset without counting a failure', async () => {
    let resets = 0;
    const t = setup({
      verify: (_t, nth) =>
        nth === 1
          ? { status: 'error_execution', error: 'limit', retryAt: (resets = t.now() + 3_600_000) }
          : verdict(true),
    });
    await t.start();
    await t.drive(() => resets > 0);
    const calls = t.calls.length;
    await t.orch().runOnce();
    expect(t.calls).toHaveLength(calls);
    expect((await t.byTitle('Build a')).factory).toMatchObject({
      verifyFailures: 0,
      reworkRounds: 0,
    });
    await t.drive(t.status('completed'), 200);
    expect(t.now()).toBeGreaterThan(resets);
  });

  it('holds the ticket when the verifier itself keeps failing', async () => {
    const t = setup({ verify: () => 'silent' });
    await t.start();
    await t.drive(() => t.run().attention !== undefined);
    expect(t.run().attention).toContain('verification could not run');
    expect(t.wm.integrated).toEqual([]);
  });

  it('discards the verdict of a verifier that changed the code', async () => {
    const t = setup({
      verify: (_t, nth) => {
        if (nth === 1) t.wm.tree = { head: 'h2', changes: '' };
        return verdict(true);
      },
    });
    await t.start();
    await t.drive(() => t.wm.restored.length > 0);
    expect(t.wm.integrated).toEqual([]);
    await t.drive(t.status('completed'));
  });

  it('gives up planning after repeated failures and can be resumed', async () => {
    const script: Script = { plan: { status: 'error_execution', error: 'overloaded' } };
    const t = setup(script);
    const id = await t.start();
    await t.drive(t.status('failed'));
    expect(t.run().error).toContain('overloaded');
    delete script.plan;
    await t.orch().factory.resume(id);
    await t.drive(t.status('completed'));
    expect(t.run().error).toBeUndefined();
  });

  it('continues from persisted state after a restart, without duplicating tickets', async () => {
    const t = setup({ plan: plan([ticket('a'), ticket('b', { blockedBy: ['a'] })]) });
    await t.start();
    await t.drive(async () => (await t.byTitle('Build a'))?.state === 'Done');
    // As if the process died between creating the tickets and recording it.
    await t.tracker.updateFactory(t.run().runId, (r) => ({
      ...r!,
      status: 'materializing',
      materialized: [],
    }));
    t.restart();
    await t.drive(t.status('completed'));
    expect(await t.tracker.fetchAllIssues()).toHaveLength(2);
  });

  it('pauses at the cost cap', async () => {
    const t = setup({}, { factory: { max_total_cost_usd: 2 } });
    await t.start();
    await t.drive(() => t.run().paused !== undefined);
    expect(t.run().paused!.reason).toContain('max_total_cost_usd');
    const calls = t.calls.length;
    for (let i = 0; i < 3; i++) await t.orch().runOnce();
    expect(t.calls).toHaveLength(calls);
  });

  it('starts nothing while paused and discards open tickets when cancelled', async () => {
    const t = setup({ plan: plan([ticket('a'), ticket('b', { blockedBy: ['a'] })]) });
    const id = await t.start();
    await t.drive(async () => (await t.byTitle('Build a'))?.state === 'Done');
    await t.orch().factory.pause(id);
    const calls = t.calls.length;
    for (let i = 0; i < 3; i++) await t.orch().runOnce();
    expect(t.calls.length - calls).toBeLessThanOrEqual(0);
    expect((await t.orch().factory.cancel(id)).ok).toBe(true);
    expect((await t.byTitle('Build a')).state).toBe('Done');
    expect((await t.byTitle('Build b')).state).toMatch(/cancel/i);
    expect((await t.orch().factory.start({ spec: 'x', specName: 'y' })).ok).toBe(true);
  });

  it('leaves the accept to a human when auto_accept is off', async () => {
    const t = setup({}, { factory: { auto_accept: false } });
    await t.start();
    await t.drive(() => t.run().attention !== undefined);
    const a = await t.byTitle('Build a');
    expect(a.state).toBe(REVIEW);
    expect(t.wm.integrated).toEqual([]);
    await t.tracker.updateIssueState(a.id, 'Done');
    await t.orch().onExternalMove(a.id);
    expect(t.wm.integrated).toEqual([a.id]);
    await t.drive(t.status('completed'));
  });

  it('in single_dir verifies each ticket before the next one touches the repo', async () => {
    const t = setup(
      {
        plan: plan([ticket('a'), ticket('b')]),
        verify: (title) => verdict(!title.endsWith('a')),
      },
      { workspace: { mode: 'single_dir' }, factory: { max_rework_rounds: 0 } },
    );
    await t.start();
    await t.drive(() => t.run().attention !== undefined);
    for (let i = 0; i < 3; i++) await t.orch().runOnce();
    // b is independent, but would be committed on top of a's rejected work.
    expect((await t.byTitle('Build b')).state).toBe('Todo');
  });

  it('refuses a second run, an empty spec, and a stale base', async () => {
    const t = setup({});
    const start = (spec: string) => t.orch().factory.start({ spec, specName: 's' });
    expect(await start(' ')).toMatchObject({ ok: false });
    t.wm.syncError = 'diverged';
    expect(await start('x')).toEqual({ ok: false, error: 'diverged' });
    t.wm.syncError = null;
    expect(await start('x')).toMatchObject({ ok: true });
    expect(await start('x')).toMatchObject({ ok: false });
  });
});
