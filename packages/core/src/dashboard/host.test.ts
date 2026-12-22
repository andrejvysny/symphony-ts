import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeUsageLimits } from '@symphony/agent-backends';
import { scaffoldProject } from '@symphony/tracker';
import {
  GateBackend,
  makeHostFixture,
  until,
  workflowMd,
  type HostFixture,
  type ProjectSpec,
  type WorkflowOptions,
} from '../host/host-test-support.js';
import { makeIssue } from '../test-support.js';
import { buildDashboardHost, type DashboardHost, type DashboardHostOptions } from './host.js';
import type { DashboardEvent } from './types.js';

/**
 * The host half of the dashboard contract over a REAL `ProjectHost` (temp WORKFLOW.md, injected
 * per-project factories). Covers the lifecycle mapping, the registry CRUD, the per-account
 * usage-limit cache and the debounced event bus.
 */

describe('buildDashboardHost', () => {
  let dir: string;
  let file: string;
  let fx: HostFixture;
  let dash: DashboardHost;

  async function boot(
    specs: ProjectSpec[],
    wf: WorkflowOptions = {},
    opts: DashboardHostOptions = {},
    seed?: (fixture: HostFixture) => void,
  ): Promise<void> {
    await writeFile(file, workflowMd(dir, specs, wf));
    fx = makeHostFixture(file);
    seed?.(fx);
    await fx.host.start();
    dash = buildDashboardHost(fx.host, fx.store, opts);
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'symphony-dash-'));
    file = path.join(dir, 'WORKFLOW.md');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fx.host.stop({ mode: 'abort' });
    fx.store.stop();
    await rm(dir, { recursive: true, force: true });
  });

  // ---- lifecycle ----

  it('opens and closes a project, and maps a ProjectHostError code', async () => {
    const repo = path.join(dir, 'shared-repo');
    await boot(
      [
        { id: 'alpha', repo, open: false },
        { id: 'beta', repo, open: false },
      ],
      { mode: 'single_dir' },
    );
    expect(dash.project('alpha')).toBeUndefined();
    expect(await dash.openProject('alpha')).toEqual({ opened: true });
    expect(dash.project('alpha')?.projectId).toBe('alpha');
    // Two single_dir projects on ONE working tree is refused by the host, code-mapped for the UI.
    const refused = await dash.openProject('beta');
    expect(refused.opened).toBe(false);
    expect(refused.code).toBe('repo_conflict');
    expect(refused.message).toContain('alpha');
    // An unregistered id maps to its own code rather than a generic failure.
    expect((await dash.openProject('nope')).code).toBe('not_registered');

    expect(await dash.closeProject('alpha')).toEqual({ closed: true });
    expect(dash.project('alpha')).toBeUndefined();
  });

  it('hands out ONE cached source per runtime instance', async () => {
    await boot([{ id: 'alpha' }]);
    expect(dash.project('alpha')).toBe(dash.project('alpha'));
  });

  // ---- registry ----

  it('lists open/status plus unregistered on-disk project keys', async () => {
    await boot([{ id: 'alpha' }, { id: 'beta', open: false }], { trackerKind: 'file' });
    await scaffoldProject({
      dataRoot: path.join(dir, 'store'),
      projectKey: 'orphan',
      seed: { identifier: 'ORP', states: [] },
    });
    const { projects } = await dash.listProjects();
    const byId = new Map(projects.map((p) => [p.project_id, p]));
    expect(byId.get('alpha')?.open).toBe(true);
    expect(byId.get('alpha')?.status).toBe('running');
    expect(byId.get('alpha')?.counts).toEqual({ running: 0, blocked: 0 });
    expect(byId.get('beta')?.open).toBe(false);
    expect(byId.get('beta')?.status).toBeNull();
    expect(byId.get('beta')?.counts).toBeNull();
    expect(byId.get('orphan')).toMatchObject({ registered: false, open: false, repo: null });
    expect(dash.capabilities()).toEqual({
      projects: true,
      settings: true,
      usage_limits: true,
      multi_project: true,
    });
  });

  it('createProject scaffolds, registers and (opt-in) opens', async () => {
    await boot([], { trackerKind: 'file' });
    const events: DashboardEvent[] = [];
    dash.subscribeEvents((ev) => events.push(ev));
    const row = await dash.createProject({
      name: 'Gamma Service',
      identifier: 'GAM',
      repo: path.join(dir, 'repo-gamma'),
      open: true,
    });
    expect(row.project_id).toBe('gamma-service'); // slug-minted key
    expect(row.registered).toBe(true);
    expect(row.open).toBe(true);
    expect(fx.host.isOpen('gamma-service')).toBe(true);
    expect(await readFile(file, 'utf8')).toContain('project_id: gamma-service');
    expect(events.map((e) => e.type).filter((t) => t.startsWith('project_'))).toEqual([
      'project_created',
      'project_opened',
    ]);
    expect(dash.knows('gamma-service')).toBe(true);
    expect(dash.knows('never-heard-of-it')).toBe(false);
  });

  it('createProject without open leaves the project closed', async () => {
    await boot([], { trackerKind: 'file' });
    const row = await dash.createProject({
      name: 'Delta',
      identifier: 'DEL',
      repo: path.join(dir, 'repo-delta'),
    });
    expect(row.open).toBe(false);
    expect(fx.host.isOpen('delta')).toBe(false);
    // Scaffolded on disk, so it is "known" even though no runtime exists.
    expect(dash.knows('delta')).toBe(true);
  });

  it('createProject slug-derives an identifier when none is given', async () => {
    await boot([], { trackerKind: 'file' });
    // Multi-word name → initials acronym.
    const multi = await dash.createProject({
      name: 'Zeta One',
      identifier: '',
      repo: path.join(dir, 'repo-zeta'),
    });
    expect(multi.identifier).toBe('ZO');
    // Single word → first alnum chars.
    const single = await dash.createProject({
      name: 'Epsilon',
      identifier: '',
      repo: path.join(dir, 'repo-epsilon'),
    });
    expect(single.identifier).toBe('EPSI');
    // Nothing alnum survives (a purely numeric name can't start with a letter) → fallback.
    const numeric = await dash.createProject({
      name: '42',
      identifier: '',
      repo: path.join(dir, 'repo-42'),
    });
    expect(numeric.identifier).toBe('SYM');
  });

  it('updateProject renames in place and emits project_updated', async () => {
    await boot([{ id: 'alpha' }], { trackerKind: 'file' });
    const events: DashboardEvent[] = [];
    dash.subscribeEvents((ev) => events.push(ev));
    const row = await dash.updateProject('alpha', { name: 'Alpha Renamed' });
    expect(row.name).toBe('Alpha Renamed');
    expect(fx.store.snapshot().config.projects[0]?.name).toBe('Alpha Renamed');
    expect(events.some((e) => e.type === 'project_updated')).toBe(true);
  });

  it('removeProject refuses an OPEN project and unregisters a closed one', async () => {
    await boot([{ id: 'alpha' }, { id: 'beta', open: false }], { trackerKind: 'file' });
    await expect(dash.removeProject('alpha')).rejects.toThrow(/open/);
    expect(await dash.removeProject('beta')).toEqual({ removed: true });
    expect(fx.store.snapshot().config.projects.map((p) => p.project_id)).toEqual(['alpha']);
    await expect(dash.removeProject('beta')).rejects.toThrow(/not registered/);
  });

  it('resolveUpload contains traversal and rejects unknown projects', async () => {
    await boot([{ id: 'alpha' }], { trackerKind: 'file' });
    const root = path.join(dir, 'store');
    expect(dash.resolveUpload('alpha', 'abc/shot.png')).toBe(
      path.join(root, 'projects', 'alpha', 'uploads', 'abc', 'shot.png'),
    );
    expect(dash.resolveUpload('alpha', '../../escape')).toBeNull();
    expect(dash.resolveUpload('ghost', 'a.png')).toBeNull();
  });

  // ---- settings ----

  it('updateSettings persists, refreshes and emits settings_changed', async () => {
    await boot([{ id: 'alpha' }]);
    const events: DashboardEvent[] = [];
    dash.subscribeEvents((ev) => events.push(ev));
    expect(dash.getSettings().agent.max_turns).toBe(1);
    await dash.updateSettings({ agent: { max_turns: 6 }, plan: { qa_mode: 'pause' } });
    expect(dash.getSettings().agent.max_turns).toBe(6);
    expect(dash.getSettings().plan.qa_mode).toBe('pause');
    expect(await readFile(file, 'utf8')).toContain('max_turns: 6');
    expect(events.filter((e) => e.type === 'settings_changed')).toHaveLength(1);
  });

  // ---- usage limits ----

  it('updatePipeline keeps the settings with the project and applies them at once', async () => {
    await boot([
      { id: 'a', open: true },
      { id: 'b', open: true },
    ]);
    const agent = async (id: string, name: string) =>
      (await dash.project(id)!.pipeline()).agents.find((x) => x.id === name);

    await dash.updatePipeline('a', {
      check_command: 'pnpm test',
      agents: {
        security: { enabled: true, effort: 'max' },
        house_style: { name: 'House style', instructions: 'No default exports.' },
      },
    });
    expect(await agent('a', 'security')).toMatchObject({ enabled: true, effort: 'max' });
    expect(await agent('a', 'house_style')).toMatchObject({ custom: true, enabled: true });
    expect((await dash.project('a')!.pipeline()).settings.check_command).toBe('pnpm test');
    expect(await agent('b', 'security')).toMatchObject({ enabled: false });
    expect(await readFile(file, 'utf8')).toContain('house_style');

    // null removes a value (JSON merge patch), and with it the reviewer.
    await dash.updatePipeline('a', { check_command: null, agents: { house_style: null } });
    expect(await agent('a', 'house_style')).toBeUndefined();
    expect((await dash.project('a')!.pipeline()).settings.check_command).toBeNull();

    const before = await readFile(file, 'utf8');
    for (const bad of [
      { max_rework_rounds: -1 },
      { agents: { mine: { enabled: true } } },
      { agents: { security: { effort: 'huge' } } },
      { no_such_setting: 1 },
    ])
      await expect(dash.updatePipeline('a', bad)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe(before);
    await expect(dash.updatePipeline('nope', {})).rejects.toMatchObject({
      code: 'project_not_open',
    });
  });

  it('caches usage limits per ACCOUNT and re-fetches after the TTL', async () => {
    const seen: Array<string | undefined> = [];
    const fetchUsageLimits = async (configDir: string | undefined): Promise<ClaudeUsageLimits> => {
      seen.push(configDir);
      return { available: false, reason: 'test' };
    };
    await boot(
      [
        { id: 'alpha', open: false, configDir: path.join(dir, 'acct-a') },
        { id: 'beta', open: false, configDir: path.join(dir, 'acct-a') },
        { id: 'gamma', open: false, configDir: path.join(dir, 'acct-b') },
      ],
      {},
      { fetchUsageLimits },
    );
    vi.useFakeTimers();
    await dash.getUsageLimits('alpha');
    await dash.getUsageLimits('beta'); // same CLAUDE_CONFIG_DIR → served from the cache
    expect(seen).toEqual([path.join(dir, 'acct-a')]);
    await dash.getUsageLimits('gamma'); // different account → its own entry
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(path.join(dir, 'acct-b'));
    await dash.getUsageLimits('alpha');
    expect(seen).toHaveLength(2); // still inside the TTL
    vi.advanceTimersByTime(180_001);
    await dash.getUsageLimits('alpha');
    expect(seen).toHaveLength(3);
  });

  // ---- event bus ----

  it('tags board events with the emitting project and coalesces a burst', async () => {
    await boot([{ id: 'alpha' }, { id: 'beta' }]);
    // Stop the poll loops so the only board notifications are the ones this test triggers.
    for (const runtime of fx.host.openProjects()) runtime.drain();
    const events: DashboardEvent[] = [];
    const off = dash.subscribeEvents((ev) => events.push(ev));
    vi.useFakeTimers();
    // 20 settled mutations back-to-back on ONE project (unblock of a non-blocked id is a no-op
    // mutation that still notifies board subscribers).
    await Promise.all(
      Array.from({ length: 20 }, () => fx.host.get('alpha')!.orchestrator.unblock('missing')),
    );
    await vi.advanceTimersByTimeAsync(250);
    const board = events.filter((e) => e.type === 'board_changed');
    expect(board.length).toBeGreaterThanOrEqual(1);
    expect(board.length).toBeLessThanOrEqual(2); // leading edge + one trailing per 200ms window
    expect(board.every((e) => e.type === 'board_changed' && e.project_id === 'alpha')).toBe(true);
    expect(board[0]).toMatchObject({
      counts: { running: 0, blocked: 0, retrying: 0, paused: 0, merge_failures: 0 },
    });
    // A different project's tick is tagged with ITS id.
    await fx.host.get('beta')!.orchestrator.unblock('missing');
    await vi.advanceTimersByTimeAsync(250);
    expect(events.some((e) => e.type === 'board_changed' && e.project_id === 'beta')).toBe(true);
    // Unsubscribing detaches everything — later ticks reach nobody.
    off();
    const before = events.length;
    await fx.host.get('alpha')!.orchestrator.unblock('missing');
    await vi.advanceTimersByTimeAsync(250);
    expect(events).toHaveLength(before);
  });

  it('emits project_opened / project_closed from the host lifecycle', async () => {
    await boot([{ id: 'alpha', open: false }]);
    const events: DashboardEvent[] = [];
    dash.subscribeEvents((ev) => events.push(ev));
    await dash.openProject('alpha');
    await dash.closeProject('alpha', { mode: 'abort' });
    const lifecycle = events.filter((e) => e.type.startsWith('project_'));
    expect(lifecycle.map((e) => e.type)).toEqual(['project_opened', 'project_closed']);
    expect(lifecycle.every((e) => 'project_id' in e && e.project_id === 'alpha')).toBe(true);
    expect(lifecycle[1]).toMatchObject({ reason: 'abort' });
  });

  // ---- fan-out ----

  it('terminateAll fans out with a per-project breakdown', async () => {
    const gates = { alpha: new GateBackend(), beta: new GateBackend() };
    await boot([{ id: 'alpha' }, { id: 'beta' }], {}, {}, (fixture) => {
      fixture.project('alpha', { issues: [makeIssue({ id: 'a1' })], backend: gates.alpha });
      fixture.project('beta', { issues: [makeIssue({ id: 'b1' })], backend: gates.beta });
    });
    await until(() => gates.alpha.running === 1 && gates.beta.running === 1);
    expect(await dash.terminateAll()).toEqual({
      terminated: 2,
      per_project: { alpha: 1, beta: 1 },
    });
  });

  it('activity() sums the open projects against the SHARED slot budget', async () => {
    const gate = new GateBackend();
    await boot([{ id: 'alpha' }, { id: 'beta' }], { implCap: 3 }, {}, (fixture) => {
      fixture.project('alpha', { issues: [makeIssue({ id: 'a1' })], backend: gate });
    });
    await until(() => gate.running === 1);
    const activity = dash.activity();
    expect(activity.global).toEqual({
      running: 1,
      slots_free: 2,
      max_concurrent_agents: 3,
      blocked: 0,
      open_projects: 2,
    });
    expect(activity.projects.map((p) => p.project_id).sort()).toEqual(['alpha', 'beta']);
    expect(activity.projects.find((p) => p.project_id === 'alpha')?.running_issues).toHaveLength(1);
  });
});
