import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryTracker } from '@symphony/tracker';
import { makeHostFixture, workflowMd, type HostFixture } from '../host/host-test-support.js';
import { makeIssue } from '../test-support.js';
import { buildProjectSource, type ProjectSource } from './project-source.js';

/**
 * The per-project dashboard surface over a REAL `ProjectRuntime` from the host fixtures (memory
 * tracker, scripted backend, fake workspace — the only real I/O is the temp WORKFLOW.md).
 *
 * The regression this file exists for: two open projects whose trackers hold the SAME issue id must
 * never be able to read or write each other's tickets through their sources.
 */

/**
 * A tracker whose issues sit in a state the orchestrator will NOT dispatch, so the board is stable
 * for the whole test while the runtime's poll loop keeps running.
 */
function parkedTracker(title: string): MemoryTracker {
  return new MemoryTracker({
    issues: [makeIssue({ id: 'i-1', identifier: 'SYM-1', title, state: 'Todo' })],
    activeStates: ['In Progress'],
    terminalStates: ['Done'],
    states: [
      { id: 'Todo', name: 'Todo', type: 'unstarted', position: 0 },
      { id: 'In Progress', name: 'In Progress', type: 'started', position: 1 },
      { id: 'Done', name: 'Done', type: 'completed', position: 2 },
    ],
  });
}

describe('buildProjectSource', () => {
  let dir: string;
  let file: string;
  let fx: HostFixture;
  let alpha: ProjectSource;
  let beta: ProjectSource;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'symphony-psrc-'));
    file = path.join(dir, 'WORKFLOW.md');
    await writeFile(file, workflowMd(dir, [{ id: 'alpha' }, { id: 'beta' }]));
    fx = makeHostFixture(file);
    fx.project('alpha', { tracker: parkedTracker('alpha ticket') });
    fx.project('beta', { tracker: parkedTracker('beta ticket') });
    await fx.host.start();
    alpha = buildProjectSource(fx.host.get('alpha')!);
    beta = buildProjectSource(fx.host.get('beta')!);
  });

  afterEach(async () => {
    await fx.host.stop({ mode: 'abort' });
    fx.store.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('reads each project OWN board even when the issue ids collide', async () => {
    const a = await alpha.getBoard();
    const b = await beta.getBoard();
    expect(a.columns['Todo']?.map((i) => i.title)).toEqual(['alpha ticket']);
    expect(b.columns['Todo']?.map((i) => i.title)).toEqual(['beta ticket']);
    // Same id + identifier in both stores — the source must not be able to confuse them.
    expect(a.columns['Todo']?.[0]?.id).toBe(b.columns['Todo']?.[0]?.id);
    expect(a.columns['Todo']?.[0]?.identifier).toBe('SYM-1');
    expect(a.states.map((s) => s.name)).toEqual(['Todo', 'In Progress', 'Done']);
  });

  it('writes through to its OWN tracker only', async () => {
    await alpha.updateIssue('i-1', { title: 'renamed by alpha' });
    expect(fx.trackers.get('alpha')?.get('i-1')?.title).toBe('renamed by alpha');
    expect(fx.trackers.get('beta')?.get('i-1')?.title).toBe('beta ticket');
    expect((await beta.getIssueDetail('i-1'))?.title).toBe('beta ticket');
  });

  it('moves and comments on its own project', async () => {
    await beta.moveIssue('i-1', 'In Progress');
    expect(fx.trackers.get('beta')?.get('i-1')?.state).toBe('In Progress');
    expect(fx.trackers.get('alpha')?.get('i-1')?.state).toBe('Todo');
    await beta.addComment('i-1', 'hello');
    expect(fx.trackers.get('beta')?.comments).toEqual([{ issueId: 'i-1', body: 'hello' }]);
    expect(fx.trackers.get('alpha')?.comments).toEqual([]);
  });

  it('creates tickets into the right project', async () => {
    const created = await alpha.createTicket({ title: 'fresh', description: 'd' });
    expect((await alpha.getBoard()).columns['Todo']?.length).toBe(2);
    expect((await beta.getBoard()).columns['Todo']?.length).toBe(1);
    expect((await alpha.getIssueDetail(created.id))?.description).toBe('d');
    expect(await beta.getIssueDetail(created.id)).toBeNull();
  });

  it('getIssueDetail carries the per-task overrides and a null worktree for a never-run ticket', async () => {
    await alpha.updateIssue('i-1', { complexity: 'simple', model: 'sonnet' });
    const detail = await alpha.getIssueDetail('i-1');
    expect(detail?.identifier).toBe('SYM-1');
    expect(detail?.complexity).toBe('simple');
    expect(detail?.model).toBe('sonnet');
    expect(detail?.status).toBe('idle');
    expect(detail?.usage).toBeNull();
    expect(detail?.worktree_path).toBeNull();
    expect(detail?.plan).toBeNull();
  });

  it('deletes an issue and refuses an unknown one', async () => {
    expect(await alpha.deleteIssue('i-1')).toEqual({ deleted: true });
    expect((await alpha.getBoard()).columns['Todo']).toEqual([]);
    expect((await beta.getBoard()).columns['Todo']?.length).toBe(1);
    await expect(alpha.deleteIssue('nope')).rejects.toThrow();
  });

  it('reports per-project capabilities and a dev-server-free status', () => {
    const caps = alpha.capabilities();
    expect(caps).toEqual({
      open: true,
      board: true,
      write: true,
      order: true, // claude-sdk default + MemoryTracker implements OrderStore
      dev_server: false, // the fixture injects no DevServerManager
      plan: true,
      factory: true,
    });
    expect(alpha.devServerStatus()).toEqual({ configured: false, running: false });
  });

  it('activity() is snapshot-only and tagged with its own project id', () => {
    expect(alpha.activity()).toEqual({
      project_id: 'alpha',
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
    });
    expect(beta.activity().project_id).toBe('beta');
  });

  it('exposes runtimeInfo + labels + sessions from its own runtime', async () => {
    expect(alpha.runtimeInfo().max_turns).toBe(1); // from the fixture WORKFLOW.md
    expect(alpha.projectId).toBe('alpha');
    await alpha.updateIssue('i-1', { labels: ['rework'] });
    expect((await alpha.listLabels()).map((l) => l.name)).toEqual(['rework']);
    expect(await beta.listLabels()).toEqual([]);
    expect(alpha.listSessions()).toEqual([]);
  });
});
