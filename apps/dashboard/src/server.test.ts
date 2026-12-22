import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createDashboardServer } from './server.js';
import { fakeHost, fakeProjectSource, multipart } from './test-support.js';

/** Two open projects that share issue ids, so a scoped request proves WHICH source it reached. */
function twoProjects(): ReturnType<typeof fakeHost> {
  return fakeHost({
    open: {
      alpha: fakeProjectSource('alpha', 'ALP-1'),
      beta: fakeProjectSource('beta', 'BET-1'),
    },
  });
}

const A = '/api/v1/projects/alpha';

describe('shell + system routes', () => {
  it('serves the HTML dashboard at / and /healthz', async () => {
    const app = createDashboardServer(fakeHost());
    const page = await app.inject({ method: 'GET', url: '/' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('Symphony');
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(health.json().status).toBe('ok');
    await app.close();
  });

  it('reports the API contract version at /api/v1/system', async () => {
    const app = createDashboardServer(fakeHost());
    const res = await app.inject({ method: 'GET', url: '/api/v1/system' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.api_version).toBe(2);
    expect(typeof body.server_version).toBe('string');
    expect(body.node).toBe(process.version);
    expect(typeof body.uptime_s).toBe('number');
    expect((await app.inject({ method: 'POST', url: '/api/v1/system' })).statusCode).toBe(405);
    await app.close();
  });

  it('exposes HOST capabilities (multi_project) and 405s writes', async () => {
    const app = createDashboardServer(fakeHost());
    const res = await app.inject({ method: 'GET', url: '/api/v1/capabilities' });
    expect(res.json()).toEqual({
      projects: true,
      settings: true,
      usage_limits: true,
      multi_project: true,
    });
    expect((await app.inject({ method: 'POST', url: '/api/v1/capabilities' })).statusCode).toBe(
      405,
    );
    await app.close();
  });

  it('closes at once while a dashboard tab is open', async () => {
    const app = createDashboardServer(fakeHost());
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const tab = await fetch(`http://127.0.0.1:${port}/api/v1/events`);
    await tab.body!.getReader().read();
    const closed = await Promise.race([
      app.close().then(() => true),
      new Promise((r) => setTimeout(() => r(false), 1_000)),
    ]);
    app.server.closeAllConnections();
    expect(closed).toBe(true);
  });

  it('serves the host-wide activity badge', async () => {
    const app = createDashboardServer(twoProjects());
    const res = await app.inject({ method: 'GET', url: '/api/v1/activity' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.global.open_projects).toBe(2);
    expect(body.global.running).toBe(2);
    expect(body.projects.map((p: { project_id: string }) => p.project_id)).toEqual([
      'alpha',
      'beta',
    ]);
    await app.close();
  });

  it('reads and updates settings', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const get = await app.inject({ method: 'GET', url: '/api/v1/settings' });
    expect(get.json().agent.backend).toBe('claude-sdk');

    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings',
      payload: { agent: { max_concurrent_agents: 8 }, polling: { interval_ms: 10_000 } },
    });
    expect(patch.statusCode).toBe(200);
    expect(host.updateSettings).toHaveBeenCalledWith({
      agent: { max_concurrent_agents: 8 },
      polling: { interval_ms: 10_000 },
    });

    const empty = await app.inject({ method: 'PATCH', url: '/api/v1/settings', payload: {} });
    expect(empty.statusCode).toBe(400);
    await app.close();
  });

  it('passes ?project through to the per-account usage limits', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const res = await app.inject({ method: 'GET', url: '/api/v1/usage-limits?project=beta' });
    expect(res.statusCode).toBe(200);
    expect(res.json().fiveHour.utilization).toBe(18);
    expect(host.getUsageLimits).toHaveBeenCalledWith('beta');
    await app.inject({ method: 'GET', url: '/api/v1/usage-limits' });
    expect(host.getUsageLimits).toHaveBeenLastCalledWith(undefined);
    expect((await app.inject({ method: 'POST', url: '/api/v1/usage-limits' })).statusCode).toBe(
      405,
    );
    await app.close();
  });

  it('terminates every session of every project (global, with a per-project breakdown)', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const res = await app.inject({ method: 'POST', url: '/api/v1/sessions/terminate-all' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ terminated: 3, per_project: { alpha: 2, beta: 1 } });
    expect(host.terminateAll).toHaveBeenCalledOnce();
    await app.close();
  });

  it('404s an unknown upload project key', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const res = await app.inject({ method: 'GET', url: '/api/v1/uploads/ghost/u/x.png' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('upload_not_found');
    expect(host.resolveUpload).toHaveBeenCalledWith('ghost', 'u/x.png');
    await app.close();
  });

  it('drops the old top-level identifier catch-all', async () => {
    const app = createDashboardServer(fakeHost());
    const res = await app.inject({ method: 'GET', url: '/api/v1/SYM-1' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
    await app.close();
  });
});

describe('project scoping', () => {
  it('routes a scoped read to the addressed project', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const alpha = await app.inject({ method: 'GET', url: `${A}/state` });
    const beta = await app.inject({ method: 'GET', url: '/api/v1/projects/beta/state' });
    expect(alpha.json().running[0].issue_identifier).toBe('ALP-1');
    expect(beta.json().running[0].issue_identifier).toBe('BET-1');
    await app.close();
  });

  it('routes a scoped WRITE to the addressed project only', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    // Same issue id in both projects — only beta's source may see it.
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/beta/issues/i1',
      payload: { title: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
    expect(host.sources.get('beta')!.updateIssue).toHaveBeenCalledWith('i1', { title: 'Renamed' });
    expect(host.sources.get('alpha')!.updateIssue).not.toHaveBeenCalled();
    await app.close();
  });

  it('409s a known-but-closed project and 404s an unknown one', async () => {
    const host = fakeHost({ open: { alpha: fakeProjectSource('alpha') }, known: ['dormant'] });
    const app = createDashboardServer(host);
    const closed = await app.inject({ method: 'GET', url: '/api/v1/projects/dormant/board' });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().error).toEqual({ code: 'project_not_open', project_id: 'dormant' });

    const unknown = await app.inject({ method: 'GET', url: '/api/v1/projects/ghost/board' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toEqual({ code: 'project_not_found', project_id: 'ghost' });
    await app.close();
  });

  it('serves per-project meta / capabilities / board / states / labels / sessions', async () => {
    const app = createDashboardServer(fakeHost());
    expect((await app.inject({ method: 'GET', url: `${A}/meta` })).json()).toMatchObject({
      backend: 'claude-sdk',
      workspace_mode: 'single_dir',
    });
    expect((await app.inject({ method: 'GET', url: `${A}/capabilities` })).json()).toEqual({
      open: true,
      board: true,
      write: true,
      order: true,
      factory: true,
      dev_server: false,
      plan: true,
    });
    const board = await app.inject({ method: 'GET', url: `${A}/board` });
    expect(board.json().states.map((s: { name: string }) => s.name)).toEqual(['Todo', 'Done']);
    expect((await app.inject({ method: 'GET', url: `${A}/states` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `${A}/labels` })).json()).toEqual([
      { id: 'l1', name: 'docs' },
    ]);
    const sessions = await app.inject({ method: 'GET', url: `${A}/sessions` });
    expect(sessions.json().sessions).toHaveLength(1);
    expect(sessions.json().sessions[0].last_action).toBe('Edit: index.ts');
    await app.close();
  });

  it('405s disallowed methods on scoped read-only routes', async () => {
    const app = createDashboardServer(fakeHost());
    expect((await app.inject({ method: 'POST', url: `${A}/state` })).statusCode).toBe(405);
    expect((await app.inject({ method: 'GET', url: `${A}/refresh` })).statusCode).toBe(405);
    expect((await app.inject({ method: 'PUT', url: `${A}/meta` })).statusCode).toBe(405);
    await app.close();
  });

  it('resolves a ticket identifier through the scoped by-identifier route', async () => {
    const app = createDashboardServer(twoProjects());
    const ok = await app.inject({ method: 'GET', url: `${A}/issues/by-identifier/ALP-1` });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().issue_identifier).toBe('ALP-1');
    // beta's identifier does not exist in alpha.
    const miss = await app.inject({ method: 'GET', url: `${A}/issues/by-identifier/BET-1` });
    expect(miss.statusCode).toBe(404);
    expect(miss.json().error.code).toBe('issue_not_found');
    await app.close();
  });

  it('rate-limits refresh PER PROJECT', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const first = await app.inject({ method: 'POST', url: `${A}/refresh` });
    const again = await app.inject({ method: 'POST', url: `${A}/refresh` });
    expect(first.statusCode).toBe(202);
    expect(first.json().operations).toEqual(['poll', 'reconcile']);
    expect(again.statusCode).toBe(429);
    // A different project has its own window.
    const other = await app.inject({ method: 'POST', url: '/api/v1/projects/beta/refresh' });
    expect(other.statusCode).toBe(202);
    expect(host.sources.get('alpha')!.requestRefresh).toHaveBeenCalledTimes(1);
    expect(host.sources.get('beta')!.requestRefresh).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('drives sessions (terminate / unblock / project terminate-all)', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const alpha = host.sources.get('alpha')!;
    const one = await app.inject({ method: 'POST', url: `${A}/sessions/r1/terminate` });
    expect(one.json().terminated).toBe(true);
    expect(alpha.terminate).toHaveBeenCalledWith('r1');
    const unblocked = await app.inject({ method: 'POST', url: `${A}/sessions/mem-1/unblock` });
    expect(unblocked.json().unblocked).toBe(true);
    expect(alpha.unblock).toHaveBeenCalledWith('mem-1');
    const all = await app.inject({ method: 'POST', url: `${A}/sessions/terminate-all` });
    expect(all.json().terminated).toBe(2);
    expect(alpha.terminateAll).toHaveBeenCalledOnce();
    expect(host.sources.get('beta')!.terminateAll).not.toHaveBeenCalled();
    await app.close();
  });

  it('routes the dev server through the HOST with the project id', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const status = await app.inject({ method: 'GET', url: `${A}/dev-server` });
    expect(status.json()).toEqual({ configured: false, running: false });
    await app.inject({ method: 'POST', url: `${A}/dev-server/start` });
    expect(host.startDevServer).toHaveBeenCalledWith('alpha');
    await app.inject({ method: 'POST', url: '/api/v1/projects/beta/dev-server/stop' });
    expect(host.stopDevServer).toHaveBeenCalledWith('beta');
    await app.close();
  });
});

describe('project registry + lifecycle', () => {
  it('lists projects without an active_project_id', async () => {
    const host = fakeHost({ open: { alpha: fakeProjectSource('alpha') }, known: ['dormant'] });
    const app = createDashboardServer(host);
    const res = await app.inject({ method: 'GET', url: '/api/v1/projects' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.active_project_id).toBeUndefined();
    expect(body.projects).toHaveLength(2);
    expect(body.projects[0]).toMatchObject({ project_id: 'alpha', open: true, status: 'running' });
    expect(body.projects[0].counts).toEqual({ running: 1, blocked: 1 });
    expect(body.projects[1]).toMatchObject({ project_id: 'dormant', open: false, counts: null });
    await app.close();
  });

  it('creates a project, forwards dev_server + open, and validates required fields', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: {
        name: 'Beta',
        identifier: 'BET',
        repo: '~/code/beta',
        dev_server: { start: 'pnpm dev', url: 'http://localhost:3000' },
        open: true,
      },
    });
    expect(ok.statusCode).toBe(201);
    expect(host.createProject).toHaveBeenCalledWith({
      name: 'Beta',
      identifier: 'BET',
      repo: '~/code/beta',
      dev_server: { start: 'pnpm dev', url: 'http://localhost:3000' },
      open: true,
    });
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { name: 'Beta' },
    });
    expect(missing.statusCode).toBe(400);
    await app.close();
  });

  it('updates a project (incl. dev_server set + clear) and rejects an empty patch', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const upd = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/alpha',
      payload: { name: 'Alpha renamed', repo: '~/code/alpha2' },
    });
    expect(upd.statusCode).toBe(200);
    expect(host.updateProject).toHaveBeenCalledWith('alpha', {
      name: 'Alpha renamed',
      repo: '~/code/alpha2',
    });
    await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/alpha',
      payload: { dev_server: null },
    });
    expect(host.updateProject).toHaveBeenLastCalledWith('alpha', { dev_server: null });
    const empty = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/alpha',
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
    await app.close();
  });

  it('refuses to remove an OPEN project with 409 project_open', async () => {
    const host = fakeHost();
    (host.removeProject as ReturnType<typeof vi.fn>).mockRejectedValue(
      Object.assign(new Error('project "alpha" is open; close it first'), { code: 'project_open' }),
    );
    const app = createDashboardServer(host);
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/projects/alpha' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('project_open');

    (host.removeProject as ReturnType<typeof vi.fn>).mockResolvedValue({ removed: true });
    const gone = await app.inject({ method: 'DELETE', url: '/api/v1/projects/dormant' });
    expect(gone.statusCode).toBe(200);
    expect(gone.json().removed).toBe(true);
    await app.close();
  });

  it('404s a registry write against an unregistered project', async () => {
    const host = fakeHost();
    (host.updateProject as ReturnType<typeof vi.fn>).mockRejectedValue(
      Object.assign(new Error('project ghost is not registered'), { code: 'not_registered' }),
    );
    const app = createDashboardServer(host);
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/projects/ghost',
      payload: { name: 'x' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('project_not_found');
    await app.close();
  });

  it('opens a project and maps a host refusal onto 409 + its code', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const ok = await app.inject({ method: 'POST', url: '/api/v1/projects/dormant/open' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ opened: true });
    expect(host.openProject).toHaveBeenCalledWith('dormant');

    (host.openProject as ReturnType<typeof vi.fn>).mockResolvedValue({
      opened: false,
      code: 'repo_conflict',
      message: 'alpha already uses that working tree',
    });
    const refused = await app.inject({ method: 'POST', url: '/api/v1/projects/dormant/open' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('repo_conflict');
    expect(refused.json().error.message).toMatch(/alpha/);
    await app.close();
  });

  it('closes a project, defaulting to a graceful drain', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const graceful = await app.inject({ method: 'POST', url: '/api/v1/projects/alpha/close' });
    expect(graceful.statusCode).toBe(200);
    expect(graceful.json().closed).toBe(true);
    expect(host.closeProject).toHaveBeenCalledWith('alpha', { mode: 'graceful' });
    await app.inject({
      method: 'POST',
      url: '/api/v1/projects/alpha/close',
      payload: { mode: 'abort' },
    });
    expect(host.closeProject).toHaveBeenLastCalledWith('alpha', { mode: 'abort' });
    await app.close();
  });

  it('no longer serves the retired switch/close endpoints', async () => {
    const app = createDashboardServer(fakeHost());
    const sw = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/switch',
      payload: { projectId: 'beta' },
    });
    // `switch` now reads as a project id with no `/open|/close` suffix → no route.
    expect(sw.statusCode).toBe(404);
    await app.close();
  });
});

describe('scoped tickets + issues', () => {
  it('creates a ticket from multipart with a file', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const { headers, payload } = multipart({
      fields: { title: 'Hello ticket', description: 'do it', stateId: 's1' },
      file: { name: 'a.txt', content: 'file-body' },
    });
    const res = await app.inject({ method: 'POST', url: `${A}/tickets`, headers, payload });
    expect(res.statusCode).toBe(201);
    expect(res.json().identifier).toBe('alpha-9');
    const create = host.sources.get('alpha')!.createTicket as ReturnType<typeof vi.fn>;
    expect(create).toHaveBeenCalledOnce();
    const arg = create.mock.calls[0]![0];
    expect(arg.title).toBe('Hello ticket');
    expect(arg.files[0].filename).toBe('a.txt');
    expect(host.sources.get('beta')!.createTicket).not.toHaveBeenCalled();

    const noTitle = multipart({ fields: { description: 'no title' } });
    const bad = await app.inject({
      method: 'POST',
      url: `${A}/tickets`,
      headers: noTitle.headers,
      payload: noTitle.payload,
    });
    expect(bad.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `${A}/tickets` })).statusCode).toBe(405);
    await app.close();
  });

  it('edits an issue, validating complexity and rejecting an empty edit', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const source = host.sources.get('alpha')!;
    const ok = await app.inject({
      method: 'PATCH',
      url: `${A}/issues/i1`,
      payload: { title: 'Renamed', priority: 2, labels: ['docs'] },
    });
    expect(ok.statusCode).toBe(200);
    expect(source.updateIssue).toHaveBeenCalledWith('i1', {
      title: 'Renamed',
      priority: 2,
      labels: ['docs'],
    });
    const cleared = await app.inject({
      method: 'PATCH',
      url: `${A}/issues/i1`,
      payload: { complexity: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(source.updateIssue).toHaveBeenLastCalledWith('i1', { complexity: null });
    const bad = await app.inject({
      method: 'PATCH',
      url: `${A}/issues/i1`,
      payload: { complexity: 'huge' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_complexity');
    const empty = await app.inject({ method: 'PATCH', url: `${A}/issues/i1`, payload: {} });
    expect(empty.statusCode).toBe(400);
    await app.close();
  });

  it('moves and deletes an issue', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const source = host.sources.get('alpha')!;
    const move = await app.inject({
      method: 'PATCH',
      url: `${A}/issues/i1/state`,
      payload: { stateId: 's2' },
    });
    expect(move.statusCode).toBe(200);
    expect(source.moveIssue).toHaveBeenCalledWith('i1', 's2');
    const badMove = await app.inject({
      method: 'PATCH',
      url: `${A}/issues/i1/state`,
      payload: {},
    });
    expect(badMove.statusCode).toBe(400);

    const del = await app.inject({ method: 'DELETE', url: `${A}/issues/i1` });
    expect(del.json().deleted).toBe(true);
    expect(source.deleteIssue).toHaveBeenCalledWith('i1');
    await app.close();
  });

  it('adds and removes an attachment', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const source = host.sources.get('alpha')!;
    const { headers, payload } = multipart({ file: { name: 'shot.png', content: 'bytes' } });
    const add = await app.inject({
      method: 'POST',
      url: `${A}/issues/i1/attachments`,
      headers,
      payload,
    });
    expect(add.statusCode).toBe(201);
    const addArg = (source.addAttachment as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(addArg[0]).toBe('i1');
    expect(addArg[1].filename).toBe('shot.png');

    const noFile = await app.inject({ method: 'POST', url: `${A}/issues/i1/attachments` });
    expect(noFile.statusCode).toBe(400);

    const rm = await app.inject({
      method: 'DELETE',
      url: `${A}/issues/i1/attachments`,
      payload: { url: '/api/v1/uploads/alpha/u/x.png' },
    });
    expect(rm.json().removed).toBe(true);
    expect(source.removeAttachment).toHaveBeenCalledWith('i1', '/api/v1/uploads/alpha/u/x.png');
    const rmBad = await app.inject({
      method: 'DELETE',
      url: `${A}/issues/i1/attachments`,
      payload: {},
    });
    expect(rmBad.statusCode).toBe(400);
    await app.close();
  });

  it('404s a missing issue detail and posts a comment', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const source = host.sources.get('alpha')!;
    const missing = await app.inject({ method: 'GET', url: `${A}/issues/nope/detail` });
    expect(missing.statusCode).toBe(404);
    const comment = await app.inject({
      method: 'POST',
      url: `${A}/issues/i1/comments`,
      payload: { body: 'looks good' },
    });
    expect(comment.statusCode).toBe(201);
    expect(source.addComment).toHaveBeenCalledWith('i1', 'looks good');
    const empty = await app.inject({
      method: 'POST',
      url: `${A}/issues/i1/comments`,
      payload: { body: '  ' },
    });
    expect(empty.statusCode).toBe(400);
    await app.close();
  });
});

describe('scoped plan + sequence', () => {
  it('starts a plan run and routes answers / edits / comments / approve', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    const source = host.sources.get('alpha')!;

    const start = await app.inject({ method: 'POST', url: `${A}/issues/i1/plan` });
    expect(start.statusCode).toBe(200);
    expect(source.startPlan).toHaveBeenCalledWith('i1', undefined);

    await app.inject({
      method: 'POST',
      url: `${A}/issues/i1/plan`,
      payload: { instructions: '  focus on the parser  ' },
    });
    expect(source.startPlan).toHaveBeenLastCalledWith('i1', 'focus on the parser');

    const answer = await app.inject({
      method: 'POST',
      url: `${A}/issues/i1/plan/answer`,
      payload: { askId: 'a1', answers: { q1: 'A' } },
    });
    expect(answer.statusCode).toBe(200);
    expect(source.answerPlanQuestion).toHaveBeenCalledWith('i1', 'a1', { q1: 'A' });

    const edit = await app.inject({
      method: 'PUT',
      url: `${A}/issues/i1/plan/markdown`,
      payload: { markdown: '# Plan' },
    });
    expect(edit.statusCode).toBe(200);

    const comment = await app.inject({
      method: 'POST',
      url: `${A}/issues/i1/plan/comments`,
      payload: { anchor: { exact: 'do it' }, body: 'scope down' },
    });
    expect(comment.statusCode).toBe(201);
    expect(comment.json().id).toBe('c1');

    const resolve = await app.inject({
      method: 'PATCH',
      url: `${A}/issues/i1/plan/comments/c1`,
      payload: { resolved: true },
    });
    expect(resolve.statusCode).toBe(200);
    expect(source.resolvePlanComment).toHaveBeenCalledWith('i1', 'c1', true);

    const approve = await app.inject({ method: 'POST', url: `${A}/issues/i1/plan/approve` });
    expect(approve.json().approved).toBe(true);
    await app.close();
  });

  it('409s a rejected plan action and 400s bad input', async () => {
    const host = fakeHost();
    const app = createDashboardServer(host);
    (host.sources.get('alpha')!.startPlan as ReturnType<typeof vi.fn>).mockResolvedValue({
      started: false,
      reason: 'no available agent slot',
    });
    const busy = await app.inject({ method: 'POST', url: `${A}/issues/i1/plan` });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().reason).toMatch(/slot/);
    const bad = await app.inject({
      method: 'POST',
      url: `${A}/issues/i1/plan/answer`,
      payload: { answers: {} },
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it('starts an ordering run and routes approve to the addressed project', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const source = host.sources.get('alpha')!;

    const tooFew = await app.inject({
      method: 'POST',
      url: `${A}/orders`,
      payload: { ticketIds: ['a'] },
    });
    expect(tooFew.json().error.code).toBe('need_two_tickets');

    const started = await app.inject({
      method: 'POST',
      url: `${A}/orders`,
      payload: { ticketIds: ['a', 'b', 'c'], instructions: 'go' },
    });
    expect(started.json().runId).toBe('run-1');
    expect(source.startOrder).toHaveBeenCalledWith(['a', 'b', 'c'], 'go');

    const approve = await app.inject({
      method: 'POST',
      url: `${A}/orders/run-1/approve`,
      payload: { order: ['a', 'b', 'c'] },
    });
    expect(approve.json().applied).toBe(2);
    expect(source.approveOrder).toHaveBeenCalledWith('run-1', ['a', 'b', 'c'], true);

    await app.inject({
      method: 'POST',
      url: `${A}/orders/run-1/approve`,
      payload: { order: ['a'], release: false },
    });
    expect(source.approveOrder).toHaveBeenLastCalledWith('run-1', ['a'], false);
    expect(host.sources.get('beta')!.approveOrder).not.toHaveBeenCalled();

    const list = await app.inject({ method: 'GET', url: `${A}/orders` });
    expect(list.json().orders).toEqual([]);
    await app.close();
  });

  it('starts a factory run from spec text and maps refusals to 409', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const source = host.sources.get('alpha')!;
    const post = (url: string, payload?: object) =>
      app.inject({ method: 'POST', url: `${A}/factory${url}`, ...(payload ? { payload } : {}) });

    expect((await post('', { spec: ' ' })).statusCode).toBe(400);
    const started = await post('', { spec: '# S', spec_name: 's.md', auto_approve: true });
    expect(started.statusCode).toBe(201);
    expect(source.startFactory).toHaveBeenCalledWith({
      spec: '# S',
      specName: 's.md',
      autoApprove: true,
    });
    const refused = await post('/f1/approve');
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toBe('not now');
    expect(source.factoryAction).toHaveBeenCalledWith('f1', 'approve');
    expect((await post('/f1/delete')).statusCode).toBe(404);
    const missing = await app.inject({ method: 'GET', url: `${A}/factory/nope` });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });
});

describe('pipeline', () => {
  it('serves the overview and patches the settings of the addressed project', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const get = await app.inject({ method: 'GET', url: `${A}/pipeline` });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toMatchObject({ unavailable: null, agents: [] });

    const payload = { agents: { security: { enabled: true } } };
    const patch = await app.inject({ method: 'PATCH', url: `${A}/pipeline`, payload });
    expect(patch.statusCode).toBe(200);
    expect(host.updatePipeline).toHaveBeenCalledWith('alpha', payload);

    const list = await app.inject({ method: 'PATCH', url: `${A}/pipeline`, payload: [1] });
    expect(list.statusCode).toBe(400);
    vi.mocked(host.updatePipeline).mockRejectedValueOnce(new Error('bad effort'));
    const bad = await app.inject({ method: 'PATCH', url: `${A}/pipeline`, payload });
    expect(bad.statusCode).toBe(400);
    expect(JSON.stringify(bad.json())).toContain('bad effort');
    await app.close();
  });

  it('starts and stops a preview, reporting a failed start as 409', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const source = host.sources.get('alpha')!;
    const url = `${A}/issues/i1/preview`;
    const ok = await app.inject({ method: 'POST', url });
    expect(ok.json()).toEqual({ ok: true, url: 'http://localhost:4100' });
    vi.mocked(source.startPreview).mockResolvedValueOnce({ ok: false, error: 'exited (1)' });
    expect((await app.inject({ method: 'POST', url })).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(200);
    expect(source.stopPreview).toHaveBeenCalledWith('i1');
    await app.close();
  });
});

describe('SSE', () => {
  /** `app.inject` cannot observe a hijacked reply — drive a real socket instead. */
  async function connect(
    app: ReturnType<typeof createDashboardServer>,
    path: string,
  ): Promise<{ res: http.IncomingMessage; text: () => string }> {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path }, resolve);
      req.on('error', reject);
    });
    res.setEncoding('utf8');
    const chunks: string[] = [];
    res.on('data', (c: string) => chunks.push(c));
    return { res, text: () => chunks.join('') };
  }

  async function waitFor(text: () => string, needle: string): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!text().includes(needle)) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${needle}: ${text()}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  it('greets with open + hello, then stamps every event with a rising seq', async () => {
    const host = twoProjects();
    const app = createDashboardServer(host);
    const { res, text } = await connect(app, '/api/v1/events');
    expect(res.headers['content-type']).toContain('text/event-stream');

    await waitFor(text, 'event: hello');
    const hello = JSON.parse(text().split('event: hello\ndata: ')[1]!.split('\n\n')[0]!) as Record<
      string,
      unknown
    >;
    expect(text().startsWith('event: open\ndata: {}\n\n')).toBe(true);
    expect(hello).toMatchObject({ type: 'hello', api_version: 2, seq: 0 });
    expect(typeof hello['server_id']).toBe('string');
    expect((hello['activity'] as { global: { open_projects: number } }).global.open_projects).toBe(
      2,
    );

    host.emit({ type: 'settings_changed' });
    await waitFor(text, '"seq":1');
    host.emit({ type: 'dev_server_changed', project_id: 'beta', running: true });
    await waitFor(text, '"seq":2');
    expect(text()).toContain('"type":"dev_server_changed"');

    // The subscription is released when the client goes away.
    expect(host.subscriberCount()).toBe(1);
    res.destroy();
    const deadline = Date.now() + 3000;
    while (host.subscriberCount() !== 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(host.subscriberCount()).toBe(0);
    await app.close();
  });

  it('streams a project session log', async () => {
    const host = fakeHost();
    const source = host.sources.get('alpha')!;
    const listeners: Array<(ev: unknown) => void> = [];
    (source.subscribeLogs as ReturnType<typeof vi.fn>).mockImplementation(
      (_id: string, cb: (ev: unknown) => void) => {
        listeners.push(cb);
        return () => {};
      },
    );
    const app = createDashboardServer(host);
    const { res, text } = await connect(app, `${A}/sessions/r1/logs`);
    await waitFor(text, 'event: open');
    expect(source.subscribeLogs).toHaveBeenCalledWith('r1', expect.any(Function));
    listeners[0]!({ type: 'text_delta', text: 'hi' });
    await waitFor(text, '"text_delta"');
    res.destroy();
    await app.close();
  });
});
