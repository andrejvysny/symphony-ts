import { execa } from 'execa';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentEvent,
  CodingAgentBackend,
  RunOptions,
  RunResult,
} from '@symphony/agent-backends';
import type { FactoryTicketPlan } from '@symphony/shared';
import { FileTracker } from '@symphony/tracker';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { testConfig } from '../test-support.js';
import { WorkspaceManager } from '../workspace/manager.js';

/**
 * The factory over the real file store and real git: only the agents are scripted. Two tickets are
 * implemented in parallel; each passes on its own, but together they conflict.
 */

let tmp: string;
const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await execa('git', args, { cwd })).stdout;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'symphony-factory-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const ticket = (key: string): FactoryTicketPlan => ({
  key,
  title: key,
  description: key,
  acceptance: [`${key} is listed`],
  requirementIds: ['R1'],
  blockedBy: [],
  complexity: 'simple',
});

it('merges parallel tickets only once they work together, and delivers a branch', async () => {
  const repo = path.join(tmp, 'repo');
  await execa('git', ['init', '-b', 'main', repo]);
  await git(repo, 'config', 'user.email', 't@example.com');
  await git(repo, 'config', 'user.name', 'T');
  await writeFile(path.join(repo, 'list.txt'), 'base\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'init');
  const mainBefore = await git(repo, 'rev-parse', 'main');

  const config = testConfig({
    workspace: { mode: 'worktree', repo, root: path.join(tmp, 'ws') },
    agent: { max_turns: 1 },
  });
  // Fails when the numbers in n-*.txt add up to more than 10: a conflict git cannot see.
  Object.assign(config.pipeline, {
    check_command:
      's=0; for f in n-*.txt; do [ -e "$f" ] && s=$((s + $(cat "$f"))); done; echo "sum $s"; [ "$s" -le 10 ]',
  });
  const tracker = new FileTracker({
    dataRoot: path.join(tmp, 'data'),
    projectKey: 'p',
    identifier: 'P',
    activeStates: config.tracker.active_states,
    terminalStates: config.tracker.terminal_states,
    reviewState: config.tracker.review_state,
    backlogState: config.tracker.backlog_state,
  });
  const wm = new WorkspaceManager(
    config.workspace as ConstructorParameters<typeof WorkspaceManager>[0],
    { timeout_ms: 60_000 },
  );
  await wm.init();

  const prompts = new Map<string, string[]>();
  const resolved: string[] = [];
  let bothStarted = 0;
  const backend: CodingAgentBackend = {
    kind: 'claude-sdk',
    async *run(opts: RunOptions): AsyncGenerator<AgentEvent, RunResult, void> {
      const at = new Date(0).toISOString();
      const ref = opts.issueRef!;
      yield { type: 'session_started', sessionId: 's', at };
      const tool = orchestrator.stages.get(ref.id)?.tool;
      const requirements = [{ requirementId: 'R1', status: 'met' as const, evidence: 'ran' }];
      if (tool?.stage === 'plan')
        await tool.submit({
          summary: '',
          requirements: [{ id: 'R1', text: 'both' }],
          outOfScope: [],
          assumptions: [],
          tickets: [ticket('one'), ticket('two')],
        });
      else if (tool?.stage === 'verify')
        await tool.submit({
          criteria: [{ criterion: 1, met: true, evidence: 'ran' }],
          blockingIssues: [],
          summary: '',
        });
      else if (tool?.stage === 'review') await tool.submit({ findings: [], summary: 'ok' });
      else if (tool?.stage === 'audit')
        await tool.submit({ requirements, followUps: [], summary: '' });
      else if (ref.id.startsWith('check:')) {
        resolved.push(opts.prompt);
        await execa('git', ['merge', 'main'], { cwd: opts.cwd, reject: false });
        await writeFile(path.join(opts.cwd, 'list.txt'), 'base\none\ntwo\n');
        await git(opts.cwd, 'add', '.');
        await git(
          opts.cwd,
          ...['-c', 'user.name=A', '-c', 'user.email=a@example.com', 'commit', '-m', 'resolve'],
        );
      } else {
        const seen = [...(prompts.get(ref.title) ?? []), opts.prompt];
        prompts.set(ref.title, seen);
        const inWs = (f: string) => path.join(opts.cwd, f);
        if (seen.length === 1) {
          bothStarted += 1;
          while (bothStarted < 2) await new Promise((r) => setTimeout(r, 5));
          await writeFile(inWs(`n-${ref.title}.txt`), '7');
          await writeFile(inWs('list.txt'), `base\n${ref.title}\n`);
        } else {
          await writeFile(inWs(`n-${ref.title}.txt`), '3');
        }
        await git(opts.cwd, 'add', '.');
        await git(
          opts.cwd,
          ...['-c', 'user.name=A', '-c', 'user.email=a@example.com', 'commit', '-m', ref.title],
        );
        await tracker.updateIssueState(ref.id, config.tracker.review_state);
      }
      const result: RunResult = {
        status: 'success',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };
      yield { type: 'result', result, at };
      return result;
    },
  };
  const orchestrator: Orchestrator = new Orchestrator({
    tracker,
    backend,
    workspaceManager: wm,
    config,
  });
  const started = await orchestrator.factory.start({
    spec: '# both',
    specName: 'spec.md',
    autoApprove: true,
  });
  expect(started).toMatchObject({ ok: true });
  const run = () => orchestrator.factory.list()[0]!;
  const deadline = Date.now() + 40_000;
  while (run().status !== 'completed') {
    if (Date.now() > deadline) throw new Error(JSON.stringify(run(), null, 1));
    await orchestrator.runOnce();
    await new Promise((r) => setTimeout(r, 20));
  }

  // The later ticket conflicted twice: git's conflict went to the resolver, and the one only the
  // check can see went back to the implementer.
  expect(resolved).toHaveLength(1);
  expect(resolved[0]).toContain('conflicts with "main" in list.txt');
  const rework = [...prompts.values()].filter((p) => p.length > 1);
  expect(rework).toHaveLength(1);
  expect(rework[0]).toHaveLength(2);
  expect(rework[0]![1]).toContain('sum 14');

  const branch = run().deliveredBranch!;
  expect(await git(repo, 'show', `${branch}:list.txt`)).toBe('base\none\ntwo');
  // The user's own checkout is untouched.
  expect(await git(repo, 'rev-parse', 'main')).toBe(mainBefore);
  expect(await readFile(path.join(repo, 'list.txt'), 'utf8')).toBe('base\n');
  expect(await git(repo, 'status', '--porcelain')).toBe('');
  // Nothing is left behind in the workspace root, and the run survives a reload.
  expect(await git(path.join(tmp, 'ws', '.repo'), 'worktree', 'list')).not.toContain('\n');
  expect((await tracker.listFactories())[0]).toMatchObject({ status: 'completed' });
  expect(await readFile(run().specPath, 'utf8')).toBe('# both');
}, 60_000);
