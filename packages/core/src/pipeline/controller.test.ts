import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ReviewSubmission } from '@symphony/agent-backends';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceOf } from './controller.js';
import { REVIEW, setup, verdict } from './test-harness.js';
import { makeIssue } from '../test-support.js';

const blocks = (title: string): ReviewSubmission => ({
  findings: [{ severity: 'blocking', title, detail: 'x.ts:1' }],
  summary: 'no',
});
const reviewers = (...on: string[]) =>
  Object.fromEntries(
    ['verifier', 'reviewer', 'security', 'qa'].map((id) => [id, { enabled: on.includes(id) }]),
  );
const AUTO = { auto_accept: true };

describe('TicketPipeline', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'pipeline-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** Commands need a directory that exists. */
  const real = (t: ReturnType<typeof setup>) => {
    const ws = { path: dir, branch: 'b', created: true };
    t.wm.createForIssue = async () => ws;
    t.wm.createReview = async () => ws;
    return t;
  };

  it('has an ordinary ticket judged and leaves the accept to the operator', async () => {
    const t = setup({});
    const id = await t.assign('Add login');
    await t.drive(async () => (await t.issue(id)).pipeline?.passed === true);
    const issue = await t.issue(id);
    expect(issue.state).toBe(REVIEW);
    expect(issue.pipeline!.records.map((r) => `${r.step} ${r.status}`).sort()).toEqual([
      'check passed',
      'reviewer passed',
      'verifier passed',
    ]);
    // Two reviewers' spend; the implementer's is in `usage`.
    expect(issue.pipeline!.costUsd).toBe(2);
    expect(t.wm.integrated).toEqual([]);

    await t.tracker.updateIssueState(id, 'Done');
    await t.orch().onExternalMove(id);
    expect((await t.issue(id)).pipeline).toMatchObject({
      mergedAt: expect.any(String),
      releasedAt: expect.any(String),
    });
  });

  it('merges by itself with auto_accept', async () => {
    const t = setup({}, { pipeline: AUTO });
    const id = await t.assign('Add login');
    await t.drive(async () => (await t.issue(id)).state === 'Done');
    expect(t.wm.integrated).toContain(id);
  });

  it('runs only the agents that are switched on, each with its own settings', async () => {
    const t = setup(
      {},
      {
        pipeline: {
          ...AUTO,
          model: 'base-model',
          agents: {
            ...reviewers('security'),
            security: { enabled: true, model: 'strong', effort: 'max', instructions: 'PCI rules' },
            naming: { instructions: 'Names must be nouns' },
          },
        },
      },
    );
    const id = await t.assign('Add login');
    await t.drive(async () => (await t.issue(id)).state === 'Done');
    const judges = t.calls.filter((c) => c.issueRef!.id.startsWith('review:'));
    expect(judges.map((c) => c.issueRef!.id.split(':')[1]).sort()).toEqual(['naming', 'security']);
    const security = judges.find((c) => c.issueRef!.id.includes('security'))!;
    expect(security).toMatchObject({ model: 'strong', effort: 'max', permissionMode: 'plan' });
    expect(security.prompt).toContain('PCI rules');
    const naming = judges.find((c) => c.issueRef!.id.includes('naming'))!;
    expect(naming).toMatchObject({ model: 'base-model', effort: 'high' });
    expect(naming.prompt).toContain('Names must be nouns');
  });

  it('sends every finding of a round back at once, and judges the new attempt afresh', async () => {
    const t = setup(
      {
        verify: (_t, nth) => verdict(nth > 1, 'login loops'),
        review: (_a, nth) => (nth > 1 ? { findings: [], summary: 'ok' } : blocks('leaks a handle')),
      },
      { pipeline: AUTO },
    );
    const id = await t.assign('Add login');
    await t.drive(async () => (await t.issue(id)).state === 'Done');
    const [first, second, ...more] = t.prompts(id);
    expect(more).toEqual([]);
    expect(first).not.toContain('leaks a handle');
    expect(second).toContain('leaks a handle');
    expect(second).toContain('login loops');
    expect((await t.issue(id)).pipeline).toMatchObject({ round: 2, reworks: 1 });
  });

  it('does not let advisory findings block', async () => {
    const t = setup(
      {
        review: () => ({
          findings: [{ severity: 'advisory', title: 'rename', detail: 'x' }],
          summary: 'fine',
        }),
      },
      { pipeline: AUTO },
    );
    const id = await t.assign('Add login');
    await t.drive(async () => (await t.issue(id)).state === 'Done');
    expect(t.prompts(id)).toHaveLength(1);
  });

  it('has conflicts resolved, and the resolved code reviewed again', async () => {
    const script = { resolve: () => void resolved++ };
    let resolved = 0;
    const t = setup(script, { pipeline: AUTO });
    const id = await t.assign('Add login');
    // Clean when first checked; another ticket is merged while the reviewers are at work.
    t.wm.behindBase = 1;
    await t.drive(async () => {
      if (t.calls.some((c) => c.issueRef!.id.startsWith('review:')) && resolved === 0)
        t.wm.baseConflicts.set(id, 'conflicts in x.ts');
      return (await t.issue(id)).state === 'Done';
    });
    expect(resolved).toBe(1);
    expect(t.prompts(`review:reviewer:${id}`)).toHaveLength(2);
    expect(t.prompts(id)).toHaveLength(1);
    const resolver = t.calls.find((c) => c.issueRef!.id === `check:${id}`)!;
    expect(resolver.disallowedTools).not.toContain('Edit');
  });

  it('sends a conflict to the implementer when the resolver is off', async () => {
    const t = setup({}, { pipeline: { ...AUTO, agents: { merge_conflict: { enabled: false } } } });
    const id = await t.assign('Add login');
    t.wm.baseConflicts.set(id, 'conflicts in x.ts');
    await t.drive(async () => (await t.issue(id)).state === 'Done');
    expect(t.prompts(id)[1]).toContain('conflicts in x.ts');
  });

  it('holds a ticket at the cost cap', async () => {
    const t = setup({}, { pipeline: { ...AUTO, max_ticket_cost_usd: 1 } });
    const id = await t.assign('Add login');
    await t.drive(async () => (await t.issue(id)).held !== undefined);
    expect((await t.issue(id)).held!.reason).toContain('max_ticket_cost_usd');
    expect(t.calls).toHaveLength(1);
  });

  it('goes on without a reviewer the operator stopped', async () => {
    const t = setup(
      {
        review: () => {
          void t.orch().terminate(`review:reviewer:${id}`);
          return 'silent';
        },
      },
      { pipeline: AUTO },
    );
    const id = await t.assign('Add login');
    await t.drive(async () => (await t.issue(id)).state === 'Done');
    expect((await t.issue(id)).pipeline!.records).toContainEqual(
      expect.objectContaining({ step: 'reviewer', status: 'skipped' }),
    );
  });

  it('picks up where it was after a restart', async () => {
    const t = setup({ verify: (_t, nth) => (nth === 1 ? 'silent' : verdict(true)) });
    const id = await t.assign('Add login');
    await t.drive(async () => (await t.issue(id)).pipeline?.failures === 1);
    t.restart();
    await t.drive(async () => (await t.issue(id)).pipeline?.passed === true);
    expect(t.prompts(id)).toHaveLength(1);
    expect(t.prompts(`review:reviewer:${id}`)).toHaveLength(1);
  });

  it('leaves tickets alone that it did not see being implemented, or when it is off', async () => {
    const t = setup({}, { pipeline: { board_tickets: false } });
    const id = await t.assign('Add login');
    const old = await t.tracker.createIssue({ title: 'Old', stateName: REVIEW });
    await t.drive(async () => (await t.issue(id)).state === REVIEW);
    for (let i = 0; i < 3; i++) await t.orch().runOnce();
    expect(t.calls).toHaveLength(1);
    t.config.pipeline.board_tickets = true;
    for (let i = 0; i < 3; i++) await t.orch().runOnce();
    expect(t.calls).toHaveLength(1);
    expect((await t.issue(old.id)).pipeline).toBeUndefined();
  });

  it('judges in single_dir against the commit the work started from', async () => {
    const t = setup({}, { workspace: { mode: 'single_dir' } });
    const id = await t.assign('Add login');
    await t.drive(async () => (await t.issue(id)).pipeline?.passed === true);
    expect(t.prompts(`review:reviewer:${id}`)[0]).toContain('git diff h1..HEAD');
  });

  describe('after the merge', () => {
    const released = (t: ReturnType<typeof setup>, id: string) => async () =>
      (await t.issue(id)).pipeline?.releasedAt !== undefined;
    const log = () => readFile(path.join(dir, 'log'), 'utf8').catch(() => '');

    it('checks, reviews, deploys, smoke-tests and writes notes, in that order', async () => {
      const t = real(
        setup(
          {},
          {
            pipeline: {
              ...AUTO,
              check_command: 'echo check >> log',
              post_merge_check: true,
              deploy_command: 'echo deploy >> log',
              smoke_command: 'echo smoke >> log',
              agents: { merge_review: { enabled: true }, release_notes: { enabled: true } },
            },
          },
        ),
      );
      const id = await t.assign('Add login');
      await t.drive(released(t, id));
      expect(await log()).toBe('check\ncheck\ndeploy\nsmoke\n');
      const steps = (await t.issue(id)).pipeline!.records.map((r) => r.step);
      expect(steps.slice(steps.indexOf('merge'))).toEqual([
        'merge',
        'post_check',
        'merge_review',
        'deploy',
        'smoke',
        'release_notes',
      ]);
      expect(await t.tracker.fetchAllIssues()).toHaveLength(1);
    });

    it('rolls back a failed smoke test and files what the incident agent found', async () => {
      const t = real(
        setup(
          {
            review: (a) =>
              a === 'incident' ? blocks('Port is hard-coded') : { findings: [], summary: 'ok' },
          },
          {
            pipeline: {
              ...AUTO,
              deploy_command: 'echo deploy >> log',
              smoke_command: 'echo unreachable; exit 1',
              rollback_command: 'echo rollback >> log',
            },
          },
        ),
      );
      const id = await t.assign('Add login');
      await t.drive(released(t, id));
      expect(await log()).toBe('deploy\nrollback\n');
      const filed = await t.byTitle('Port is hard-coded');
      expect(filed).toMatchObject({ state: 'Backlog', labels: ['incident'] });
      const incident = t.calls.find((c) => c.issueRef!.id === `release:${id}`)!;
      expect(incident.prompt).toContain('unreachable');
    });

    it('does not deploy what the post-merge review rejects', async () => {
      const t = real(
        setup(
          {
            review: (a) =>
              a === 'merge_review' ? blocks('Clash') : { findings: [], summary: '' + a },
          },
          {
            pipeline: {
              ...AUTO,
              deploy_command: 'echo deploy >> log',
              agents: { merge_review: { enabled: true } },
            },
          },
        ),
      );
      const id = await t.assign('Add login');
      await t.drive(released(t, id));
      expect(await log()).toBe('');
      expect((await t.issue(id)).pipeline!.records).toContainEqual(
        expect.objectContaining({ step: 'deploy', status: 'skipped' }),
      );
      expect(await t.byTitle('Clash')).toBeDefined();
    });
  });
});

describe('acceptanceOf', () => {
  it("uses the ticket's own criteria, else the request itself", () => {
    const of = (description: string) => acceptanceOf(makeIssue({ id: 'x', description }));
    expect(
      of('Do it.\n\n## Acceptance criteria\n- [ ] A works\n2. B works\n\n## Notes\n- no'),
    ).toEqual(['A works', 'B works']);
    expect(of('- a list that is not criteria')).toHaveLength(1);
  });
});
