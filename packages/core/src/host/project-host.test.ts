import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeIssue } from '../test-support.js';
import { WorkflowStore } from '../workflow/store.js';
import {
  FrozenCandidateTracker,
  GateBackend,
  makeHostFixture,
  until,
  workflowMd,
  type HostFixture,
} from './host-test-support.js';
import { ProjectHostError, type LifecycleEvent } from './project-host.js';

/**
 * End-to-end tests for the supervisor layer: N projects running concurrently in one process against
 * ONE shared concurrency budget and ONE global WORKFLOW.md. Everything per-project is injected
 * (memory tracker, scripted backend, fake workspace, no bridge/dev-server), so the only real I/O is
 * the temp WORKFLOW.md the host reads and writes back.
 *
 * Real timers throughout: several orchestrators interleave their own async mutation queues with the
 * worker/backend generators, and every assertion is about what eventually settles — fake timers
 * would pin down the scheduler, not the coordination these tests exist to cover.
 */

const todo = (id: string) => makeIssue({ id, state: 'Todo' });

const memoryStates = { activeStates: ['Todo', 'In Progress'], terminalStates: ['Done'] };

/** The `open` flag as it now sits on disk (a fresh store, so nothing is served from memory). */
async function persistedOpen(file: string, projectId: string): Promise<boolean | undefined> {
  const { config } = await new WorkflowStore(file).load();
  return config.projects.find((p) => p.project_id === projectId)?.open;
}

describe('ProjectHost', () => {
  let dir: string;
  let file: string;
  let fx: HostFixture | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'symphony-host-'));
    file = path.join(dir, 'WORKFLOW.md');
    fx = undefined;
  });

  afterEach(async () => {
    await fx?.host.stop({ mode: 'abort' });
    fx?.store.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('isolates two projects whose trackers hold the SAME issue id', async () => {
    await writeFile(file, workflowMd(dir, [{ id: 'alpha' }, { id: 'beta' }]));
    const { host, project } = (fx = makeHostFixture(file));
    const alpha = new GateBackend();
    const beta = new GateBackend();
    project('alpha', { issues: [todo('SYM-1')], backend: alpha });
    project('beta', { issues: [todo('SYM-1')], backend: beta });

    await host.start();
    await until(() => alpha.running === 1 && beta.running === 1);

    const runningOf = (id: string): string[] =>
      host
        .get(id)!
        .orchestrator.snapshot()
        .running.map((r) => r.issue_id);
    expect(runningOf('alpha')).toEqual(['SYM-1']);
    expect(runningOf('beta')).toEqual(['SYM-1']);
    // Same issue id in two projects: each slot is attributed to its own project, no cross-talk.
    expect(host.slots().impl.stats().byProject).toEqual({ alpha: 1, beta: 1 });
    expect(
      host
        .list()
        .filter((p) => p.open)
        .map((p) => p.project_id),
    ).toEqual(['alpha', 'beta']);
  });

  it('never exceeds the global impl budget across three projects, and every project eventually runs', async () => {
    await writeFile(file, workflowMd(dir, [{ id: 'a' }, { id: 'b' }, { id: 'c' }], { implCap: 2 }));
    const { host, project } = (fx = makeHostFixture(file));
    // One candidate each, so a single project can never legitimately hold the whole pool (the
    // pool's anti-deadlock rule lets the FIRST poller take every free slot it has work for).
    const gates = new Map(['a', 'b', 'c'].map((id) => [id, new GateBackend()]));
    for (const [id, backend] of gates) project(id, { issues: [todo(`${id}-1`)], backend });

    await host.start();
    const live = (): number => [...gates.values()].reduce((n, g) => n + g.running, 0);
    await until(() => live() === 2);

    // Hold the pool saturated for a while: no poll cycle of any project may over-commit it.
    for (let i = 0; i < 12; i++) {
      expect(live()).toBeLessThanOrEqual(2);
      expect(host.slots().impl.inUse()).toBeLessThanOrEqual(2);
      await new Promise((r) => setTimeout(r, 20));
    }
    expect([...gates.values()].filter((g) => g.starts > 0)).toHaveLength(2);

    // Keep releasing: the freed slots must reach the starved project, not go back to the releaser.
    await until(async () => {
      for (const gate of gates.values()) gate.releaseAll();
      await new Promise((r) => setTimeout(r, 20));
      return [...gates.values()].every((g) => g.starts > 0);
    });
    expect(live()).toBeLessThanOrEqual(2);
  });

  it('graceful close waits for the in-flight run, returns its slot and persists open:false', async () => {
    await writeFile(file, workflowMd(dir, [{ id: 'alpha' }]));
    const { host, project } = (fx = makeHostFixture(file));
    const gate = new GateBackend();
    project('alpha', { issues: [todo('SYM-1')], backend: gate });
    await host.start();
    await until(() => gate.running === 1);

    const runtime = host.get('alpha')!;
    let settled = false;
    const closing = host.close('alpha', { mode: 'graceful', timeoutMs: 10_000 }).then((r) => {
      settled = true;
      return r;
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(settled).toBe(false);
    expect(runtime.status).toBe('draining');
    expect(gate.running).toBe(1);

    gate.releaseAll();
    expect(await closing).toEqual({ closed: true });
    expect(runtime.status).toBe('closed');
    expect(host.slots().impl.inUseFor('alpha')).toBe(0);
    expect(host.get('alpha')).toBeUndefined();
    expect(await persistedOpen(file, 'alpha')).toBe(false);
  });

  it('abort close returns promptly and checkpoints the agent session onto the issue', async () => {
    await writeFile(file, workflowMd(dir, [{ id: 'alpha' }]));
    const { host, project, trackers } = (fx = makeHostFixture(file));
    // Emits tool_use/tool_result, so the run counts as having done work — the predicate that gates
    // warm-resume checkpointing (a session with no side effects is not worth resuming).
    const gate = new GateBackend(true);
    project('alpha', { issues: [todo('SYM-1')], backend: gate });
    await host.start();
    await until(() => gate.running === 1);

    const startedAt = Date.now();
    expect(await host.close('alpha', { mode: 'abort', timeoutMs: 10_000 })).toEqual({
      closed: true,
    });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(host.slots().impl.inUseFor('alpha')).toBe(0);

    const parked = await trackers.get('alpha')!.fetchIssueById('SYM-1');
    expect(parked?.resume?.sessionId).toBe('sess-1');
  });

  it('isolates an open failure: the bad project registers nothing, the good one keeps running', async () => {
    await writeFile(file, workflowMd(dir, [{ id: 'alpha' }, { id: 'beta' }]));
    const { host, project, failWorkspaceFor } = (fx = makeHostFixture(file));
    const alpha = new GateBackend();
    project('alpha', { issues: [todo('SYM-1')], backend: alpha });
    project('beta', { issues: [todo('SYM-2')] });
    failWorkspaceFor.add('beta');

    await host.start(); // allSettled: beta's rejection must not abort alpha
    await until(() => alpha.running === 1);

    expect(host.get('beta')).toBeUndefined();
    expect(host.isOpen('beta')).toBe(false);
    expect(host.slots().impl.inUseFor('beta')).toBe(0);
    expect(host.slots().impl.stats().byProject).toEqual({ alpha: 1 });
    const beta = host.list().find((p) => p.project_id === 'beta');
    expect(beta?.status).toBe('error');
    expect(beta?.last_error).toContain('workspace init refused');
    expect(host.get('alpha')?.status).toBe('running');

    await expect(host.open('beta')).rejects.toThrow('workspace init refused');
  });

  it('parks a project whose poll cycle throws, leaving the other one untouched', async () => {
    await writeFile(file, workflowMd(dir, [{ id: 'alpha' }, { id: 'beta' }]));
    const { host, project } = (fx = makeHostFixture(file));
    const alpha = new GateBackend();
    project('alpha', { issues: [todo('A-1')], backend: alpha });
    // A frozen candidate makes the orchestrator's in-place `entry.issue.state` write on pickup
    // throw — a rejection that genuinely escapes `cycle()` (every tracker read there is guarded).
    project('beta', {
      tracker: new FrozenCandidateTracker({ issues: [todo('B-1')], ...memoryStates }),
    });
    const events: LifecycleEvent[] = [];
    host.subscribeLifecycle((ev) => events.push(ev));

    await host.start();
    await until(() => host.get('beta')?.status === 'error');

    expect(host.get('beta')!.lastError).toBeTruthy();
    expect(host.slots().impl.inUseFor('beta')).toBe(0); // the failed dispatch gave its slot back
    expect(events.some((e) => e.type === 'error' && e.projectId === 'beta')).toBe(true);

    await until(() => alpha.running === 1);
    expect(host.get('alpha')?.status).toBe('running');
    expect(host.list().find((p) => p.project_id === 'beta')?.status).toBe('error');
  });

  it('refuses a second single_dir project on the same repo, and a colliding project key', async () => {
    const shared = path.join(dir, 'repo-shared');
    await writeFile(
      file,
      workflowMd(
        dir,
        [
          { id: 'one', repo: shared },
          { id: 'two', repo: shared, open: false },
          { id: 'a.b', repo: path.join(dir, 'repo-dotted'), open: false },
          { id: 'a_b', repo: path.join(dir, 'repo-underscored'), open: false },
        ],
        { mode: 'single_dir' },
      ),
    );
    const { host, project } = (fx = makeHostFixture(file));
    for (const id of ['one', 'two', 'a.b', 'a_b']) project(id, { issues: [] });

    await host.start();
    expect(host.isOpen('one')).toBe(true);

    await expect(host.open('two')).rejects.toMatchObject({ code: 'repo_conflict' });
    expect(host.isOpen('two')).toBe(false);

    await host.open('a.b');
    await expect(host.open('a_b')).rejects.toMatchObject({ code: 'key_conflict' });
    expect(host.isOpen('a_b')).toBe(false);

    await expect(host.open('nope')).rejects.toBeInstanceOf(ProjectHostError);
  });

  it('serializes concurrent persistGlobal writes so none are lost', async () => {
    await writeFile(file, workflowMd(dir, [{ id: 'alpha', open: false }]));
    const { host } = (fx = makeHostFixture(file));
    await host.start();

    const ids = Array.from({ length: 8 }, (_, i) => `marker-${i}`);
    await Promise.all(
      ids.map((id) =>
        host.persistGlobal((raw) => {
          (raw['projects'] as unknown[]).push({
            name: id,
            project_id: id,
            repo: path.join(dir, id),
          });
        }),
      ),
    );

    const { config } = await new WorkflowStore(file).load();
    const persisted = config.projects.map((p) => p.project_id);
    for (const id of ids) expect(persisted).toContain(id);
    expect(persisted).toHaveLength(ids.length + 1);
  });

  it('migrates a legacy tracker.project_id into projects[].open on start', async () => {
    await writeFile(
      file,
      workflowMd(dir, [{ id: 'legacy', open: false }], { legacyProjectId: 'legacy' }),
    );
    const { host, project } = (fx = makeHostFixture(file));
    project('legacy', { issues: [] });

    await host.start();

    expect(host.isOpen('legacy')).toBe(true);
    expect(await persistedOpen(file, 'legacy')).toBe(true);
  });

  it('refreshAll resizes the shared pools and recomposes every open project', async () => {
    await writeFile(file, workflowMd(dir, [{ id: 'alpha' }], { implCap: 2 }));
    const { host, project } = (fx = makeHostFixture(file));
    project('alpha', { issues: [] });
    await host.start();
    const runtime = host.get('alpha')!;
    expect(host.slots().impl.capacity()).toBe(2);

    await writeFile(file, workflowMd(dir, [{ id: 'alpha' }], { implCap: 5, planCap: 3 }));
    await host.refreshAll();

    expect(host.slots().impl.capacity()).toBe(5);
    expect(host.slots().plan.capacity()).toBe(3);
    // The per-project config is recomposed through the orchestrator's own reload hook, so the
    // namespaced roots survive while the reloadable knobs move.
    await until(() => runtime.config().agent.max_concurrent_agents === 5);
    expect(runtime.config().workspace.root).toBe(path.join(dir, 'ws', 'alpha'));
  });

  it('fans board changes out tagged by project and reports open/close lifecycle', async () => {
    await writeFile(file, workflowMd(dir, [{ id: 'alpha' }, { id: 'beta', open: false }]));
    const { host, project } = (fx = makeHostFixture(file));
    project('alpha', { issues: [] });
    project('beta', { issues: [] });
    const boards: string[] = [];
    const lifecycle: LifecycleEvent[] = [];
    host.subscribeBoard((id) => boards.push(id));
    host.subscribeLifecycle((ev) => lifecycle.push(ev));

    await host.start();
    await until(() => boards.includes('alpha'));
    expect(boards.every((id) => id === 'alpha')).toBe(true);

    await host.open('beta');
    await until(() => boards.includes('beta'));
    await host.close('beta', { mode: 'abort' });

    expect(lifecycle.filter((e) => e.type === 'opened').map((e) => e.projectId)).toEqual([
      'alpha',
      'beta',
    ]);
    expect(lifecycle.filter((e) => e.type === 'closed').map((e) => e.projectId)).toEqual(['beta']);

    // Detached on close: no further board event may be tagged 'beta'.
    const seen = boards.filter((id) => id === 'beta').length;
    await new Promise((r) => setTimeout(r, 120));
    expect(boards.filter((id) => id === 'beta')).toHaveLength(seen);
  });
});
