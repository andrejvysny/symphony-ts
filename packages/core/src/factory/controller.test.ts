import { describe, expect, it } from 'vitest';
import {
  audit,
  plan,
  REVIEW,
  setup,
  ticket,
  verdict,
  type Script,
} from '../pipeline/test-harness.js';

/** One reviewer is enough here; the pipeline has its own tests. */
function factory(script: Script, over: Record<string, unknown> = {}) {
  const pipeline = { agents: { reviewer: { enabled: false } }, ...(over['pipeline'] as object) };
  return setup(script, { ...over, pipeline });
}

describe('FactoryController', () => {
  it('drives a spec through plan, implementation, verification, merge and audit', async () => {
    const t = factory({ plan: plan([ticket('b', { blockedBy: ['a'] }), ticket('a')]) });
    await t.start();
    await t.drive(t.status('completed'));

    const a = await t.byTitle('Build a');
    const b = await t.byTitle('Build b');
    expect([a.state, b.state]).toEqual(['Done', 'Done']);
    // The dependency held: b was implemented only after a had been merged.
    expect(t.wm.integrated.indexOf(a.id)).toBeLessThan(t.wm.integrated.indexOf(b.id));
    const order = t.calls.map((c) => c.issueRef!.id);
    expect(order.indexOf(b.id)).toBeGreaterThan(order.indexOf(`review:verifier:${a.id}`));
    expect(a.description).toContain('a works');
    expect(t.run().deliveredBranch).toMatch(/^symphony\/factory-/);
    // planner + auditor; each ticket carries its implementer and verifier
    expect(t.run().usage?.costUsd).toBe(2);
    expect((await t.orch().factory.detail(t.run().runId))!.costUsd).toBe(6);
  });

  it('never lets a judge edit, and gives the planner a read-only session', async () => {
    const t = factory({});
    await t.start();
    await t.drive(t.status('completed'));
    const stages = t.calls.filter((c) => c.issueRef!.id.includes(':'));
    expect(stages.map((c) => c.permissionMode)).toEqual([
      'plan',
      'bypassPermissions',
      'bypassPermissions',
    ]);
    for (const s of stages)
      expect(s.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write']));
  });

  it('starts nothing before the operator approves the plan', async () => {
    const t = factory({});
    const id = await t.start(false);
    await t.drive(t.status('awaiting_approval'));
    await t.orch().runOnce();
    expect(await t.tracker.fetchAllIssues()).toEqual([]);
    expect((await t.orch().factory.approve(id)).ok).toBe(true);
    await t.drive(t.status('completed'));
    expect((await t.orch().factory.approve(id)).ok).toBe(false);
  });

  it('sends rejected work back with the findings, then merges the fixed version', async () => {
    const t = factory({ verify: (_t, nth) => verdict(nth > 1, 'crashes on empty input') });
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
    const t = factory(
      {
        plan: plan([ticket('a'), ticket('b', { blockedBy: ['a'] })]),
        verify: () => verdict(false),
      },
      { pipeline: { max_rework_rounds: 1 } },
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
    const t = factory({});
    await t.start();
    await t.drive(async () => (await t.tracker.fetchAllIssues()).length === 1);
    const a = await t.byTitle('Build a');
    t.config.pipeline.agents['merge_conflict'] = { enabled: false };
    t.wm.baseConflicts.set(a.id, 'conflicts with "main" in x.ts');
    await t.drive(t.status('completed'));
    const prompts = t.calls.filter((c) => c.issueRef!.id === a.id).map((c) => c.prompt);
    expect(prompts[1]).toContain('conflicts with "main" in x.ts');
  });

  it('merges nothing the verification command rejects, whatever the agents say', async () => {
    const t = factory(
      {},
      { pipeline: { check_command: 'echo boom; exit 3', max_rework_rounds: 0 } },
    );
    t.wm.createForIssue = async (i) => {
      t.wm.created.push(i.id);
      return { path: '/tmp', branch: 'x', created: true };
    };
    await t.start();
    await t.drive(() => t.run().attention !== undefined);
    expect(t.wm.integrated).toEqual([]);
    expect(t.calls.some((c) => c.issueRef!.id.startsWith('review:'))).toBe(false);
    expect((await t.byTitle('Build a')).pipeline?.findings).toContain('boom');
  });

  it('repeats the gate, not the verdict, when the base moved during verification', async () => {
    const t = factory({}, { pipeline: { check_command: 'true' } });
    t.wm.createForIssue = async () => ({ path: '/tmp', branch: 'x', created: true });
    t.wm.createReview = async () => ({ path: '/tmp', branch: 'x', created: true });
    t.wm.behindBase = 1;
    await t.start();
    await t.drive(t.status('completed'));
    expect(t.wm.behindBase).toBe(0);
    expect(t.calls.filter((c) => c.issueRef!.id.startsWith('review:'))).toHaveLength(1);
  });

  it('closes gaps the audit finds with new tickets, a bounded number of times', async () => {
    const t = factory(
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
    const t = factory({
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
    expect((await t.byTitle('Build a')).pipeline).toMatchObject({
      failures: 0,
      reworks: 0,
    });
    await t.drive(t.status('completed'), 200);
    expect(t.now()).toBeGreaterThan(resets);
  });

  it('holds the ticket when the verifier itself keeps failing', async () => {
    const t = factory({ verify: () => 'silent' });
    await t.start();
    await t.drive(() => t.run().attention !== undefined);
    expect(t.run().attention).toContain('verifier could not run');
    expect(t.wm.integrated).toEqual([]);
  });

  it('discards the verdict of a verifier that changed the code', async () => {
    const t = factory({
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
    const t = factory(script);
    const id = await t.start();
    await t.drive(t.status('failed'));
    expect(t.run().error).toContain('overloaded');
    delete script.plan;
    await t.orch().factory.resume(id);
    await t.drive(t.status('completed'));
    expect(t.run().error).toBeUndefined();
  });

  it('continues from persisted state after a restart, without duplicating tickets', async () => {
    const t = factory({ plan: plan([ticket('a'), ticket('b', { blockedBy: ['a'] })]) });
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
    const t = factory({}, { factory: { max_total_cost_usd: 2 } });
    await t.start();
    await t.drive(() => t.run().paused !== undefined);
    expect(t.run().paused!.reason).toContain('max_total_cost_usd');
    const calls = t.calls.length;
    for (let i = 0; i < 3; i++) await t.orch().runOnce();
    expect(t.calls).toHaveLength(calls);
  });

  it('starts nothing while paused and discards open tickets when cancelled', async () => {
    const t = factory({ plan: plan([ticket('a'), ticket('b', { blockedBy: ['a'] })]) });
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
    const t = factory({}, { factory: { auto_accept: false } });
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
    const t = factory(
      {
        plan: plan([ticket('a'), ticket('b')]),
        verify: (title) => verdict(!title.endsWith('a')),
      },
      { workspace: { mode: 'single_dir' }, pipeline: { max_rework_rounds: 0 } },
    );
    await t.start();
    await t.drive(() => t.run().attention !== undefined);
    for (let i = 0; i < 3; i++) await t.orch().runOnce();
    // b is independent, but would be committed on top of a's rejected work.
    expect((await t.byTitle('Build b')).state).toBe('Todo');
  });

  it('refuses a second run, an empty spec, and a stale base', async () => {
    const t = factory({});
    const start = (spec: string) => t.orch().factory.start({ spec, specName: 's' });
    expect(await start(' ')).toMatchObject({ ok: false });
    t.wm.syncError = 'diverged';
    expect(await start('x')).toEqual({ ok: false, error: 'diverged' });
    t.wm.syncError = null;
    expect(await start('x')).toMatchObject({ ok: true });
    expect(await start('x')).toMatchObject({ ok: false });
  });
});
