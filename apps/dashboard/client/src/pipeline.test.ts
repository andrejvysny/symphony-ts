/** The logic behind the pipeline view: where a ticket is, what an agent does, what a form saves. */

import { describe, expect, it } from 'vitest';
import { EMPTY, reduceLog } from './agent-log.js';
import { reviewerId } from './agents.js';
import type { BoardPipelineDTO, LiveStage } from './api.js';
import { gateProgress, gateSteps, placeAll } from './pipeline-model.js';
import { settingsPatch, toForm } from './pipeline-settings.js';
import { boardIssue, boardOf, pipelineOverview, runtimeInfo } from './test-support.js';

const pipe = (over: Partial<BoardPipelineDTO> = {}): BoardPipelineDTO => ({
  round: 1,
  reworks: 0,
  steps: [],
  passed: false,
  merged: false,
  released: false,
  ...over,
});
const stage = (step: string, issueId: string): LiveStage => ({
  key: `review:${step}:${issueId}`,
  step,
  issueId,
  identifier: issueId,
  startedAt: '2026-01-01T00:00:00Z',
});
const at = (
  issue: ReturnType<typeof boardIssue>,
  live: LiveStage[] = [],
  others: Array<ReturnType<typeof boardIssue>> = [],
) =>
  placeAll(boardOf(issue, ...others), pipelineOverview({ live }), runtimeInfo()).get(issue.id)?.at;

describe('where a ticket is', () => {
  it.each([
    ['backlog', boardIssue('A', 'Backlog'), 'backlog', 'rest'],
    ['waiting for an agent', boardIssue('A', 'Todo'), 'implement', 'queued'],
    ['implementing', boardIssue('A', 'In Progress', { status: 'running' }), 'implement', 'live'],
    ['agent asked', boardIssue('A', 'In Progress', { status: 'blocked' }), 'implement', 'you'],
    ['before the checks', boardIssue('A', 'Review', { pipeline: pipe() }), 'check', 'queued'],
    [
      'checks passed',
      boardIssue('A', 'Review', {
        pipeline: pipe({ steps: [{ step: 'check', status: 'passed' }] }),
      }),
      'review',
      'queued',
    ],
    ['all passed', boardIssue('A', 'Review', { pipeline: pipe({ passed: true }) }), 'merge', 'you'],
    ['no pipeline', boardIssue('A', 'Review'), 'merge', 'you'],
    [
      'gave up at a reviewer',
      boardIssue('A', 'Review', {
        held: 'Sent back 3 times',
        pipeline: pipe({ steps: [{ step: 'verifier', status: 'failed' }] }),
      }),
      'review',
      'you',
    ],
    [
      'merged, not released',
      boardIssue('A', 'Done', { pipeline: pipe({ merged: true }) }),
      'release',
      'queued',
    ],
    ['done', boardIssue('A', 'Done'), 'done', 'rest'],
  ])('%s', (_name, issue, lane, state) => {
    expect(at(issue)).toMatchObject({ lane, state });
  });

  it('is with the reviewers that are at work', () => {
    const issue = boardIssue('A', 'Review', { pipeline: pipe() });
    expect(at(issue, [stage('security', 'A')])).toEqual({
      lane: 'review',
      state: 'live',
      note: 'security agent at work',
    });
    expect(at(issue, [stage('security', 'B')])).toMatchObject({ state: 'queued' });
  });

  it('waits for a blocker only until that is done', () => {
    const issue = boardIssue('A', 'Todo', { blocked_by: ['B'] });
    expect(at(issue, [], [boardIssue('B', 'Todo')])?.note).toBe('Waits for B');
    expect(at(issue, [], [boardIssue('B', 'Done')])?.note).toBe('Waiting for an agent');
  });

  it('leaves cancelled tickets out', () => {
    expect(at(boardIssue('A', 'Cancelled'))).toBeUndefined();
  });

  it('lists only the reviewers that are on, with their results', () => {
    const o = pipelineOverview({ live: [stage('security', 'A')] });
    expect(gateSteps(o)).toEqual(['check', 'verifier', 'security']);
    const issue = boardIssue('A', 'Review', {
      pipeline: pipe({ steps: [{ step: 'check', status: 'passed' }] }),
    });
    expect(gateProgress(issue, o).map((s) => s.state)).toEqual(['passed', 'todo', 'live']);
  });
});

describe('agent log', () => {
  const events = (...list: Array<Parameters<typeof reduceLog>[1]>) => list.reduce(reduceLog, EMPTY);

  it('joins text pieces and follows a tool call to its result', () => {
    const running = events(
      { type: 'session_started' },
      { type: 'text_delta', text: 'Reading ' },
      { type: 'text_delta', text: 'the code.' },
      { type: 'tool_use', toolName: 'Bash', toolUseId: '1', input: { command: 'pnpm test\nx' } },
    );
    expect(running.phase).toBe('act');
    expect(running.lines.map((l) => l.text)).toEqual(['Reading the code.', 'Bash']);
    expect(running.lines[1]?.detail).toBe('pnpm test');

    const done = reduceLog(running, { type: 'tool_result', toolUseId: '1', isError: true });
    expect(done.phase).toBe('observe');
    expect(done.lines[1]?.ok).toBe(false);
    expect(done.tools).toEqual([{ name: 'Bash', count: 1 }]);
  });

  it('shows why a turn failed', () => {
    const log = events({ type: 'turn_failed', error: 'prompt too large' });
    expect(log).toMatchObject({
      phase: 'failed',
      lines: [{ kind: 'error', text: 'prompt too large' }],
    });
  });
});

describe('pipeline form', () => {
  const form = toForm(pipelineOverview().settings);

  it('saves only what changed, and clears an emptied command', () => {
    expect(settingsPatch(form, form)).toEqual({});
    expect(settingsPatch(form, { ...form, check_command: ' ', max_rework_rounds: '5' })).toEqual({
      check_command: null,
      max_rework_rounds: 5,
    });
    expect(settingsPatch(form, { ...form, preview_start: 'pnpm dev' })).toEqual({
      preview: { start: 'pnpm dev' },
    });
  });

  it('names a reviewer after what the user typed', () => {
    expect(reviewerId('Money rules', [])).toBe('money_rules');
    expect(reviewerId('Peňažné pravidlá', [])).toBe('penazne_pravidla');
    expect(reviewerId('QA', ['qa'])).toBe('qa_2');
    expect(reviewerId('検査', [])).toBe('reviewer');
  });
});
