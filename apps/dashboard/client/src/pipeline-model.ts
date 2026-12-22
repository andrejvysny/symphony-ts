/** Where a ticket stands in the pipeline. Pure, so the board, the diagram and the ticket agree. */

import type {
  BoardData,
  BoardIssueDTO,
  LiveStage,
  PipelineAgentInfo,
  PipelineOverview,
  RuntimeInfo,
  StageStatus,
} from './api.js';

/** The boxes of the diagram, left to right. */
export type Lane = 'backlog' | 'implement' | 'check' | 'review' | 'merge' | 'release' | 'done';

export type StepState = StageStatus | 'live' | 'todo';

const STEP_NAMES: Record<string, string> = {
  check: 'Checks',
  merge: 'Merge',
  post_check: 'Check after merge',
  deploy: 'Deploy',
  smoke: 'Smoke test',
  rollback: 'Rollback',
};

/** Display name of a step: a fixed one, or that of the agent. */
export function stepName(step: string, agents: readonly PipelineAgentInfo[]): string {
  return STEP_NAMES[step] ?? agents.find((a) => a.id === step)?.name ?? step.replaceAll('_', ' ');
}

/** The steps a ticket takes before the merge, given what is switched on. */
export function gateSteps(o: PipelineOverview): string[] {
  return ['check', ...o.agents.filter((a) => a.phase === 'review' && a.enabled).map((a) => a.id)];
}

export function liveFor(o: PipelineOverview | null, issueId: string): LiveStage[] {
  return o?.live.filter((s) => s.issueId === issueId) ?? [];
}

/** Each step of the current attempt before the merge, in order. */
export function gateProgress(
  issue: BoardIssueDTO,
  o: PipelineOverview,
): Array<{ step: string; state: StepState }> {
  const live = new Set(liveFor(o, issue.id).map((s) => s.step));
  const done = new Map(issue.pipeline?.steps.map((s) => [s.step, s.status]));
  return gateSteps(o).map((step) => ({
    step,
    state: live.has(step) ? 'live' : (done.get(step) ?? 'todo'),
  }));
}

export interface Position {
  lane: Lane;
  /** `live`: an agent or command is at work. `queued`: waits for one. `you`: needs the operator. */
  state: 'live' | 'queued' | 'you' | 'rest';
  /** One line for a card or tooltip. */
  note: string;
}

const RELEASE_STEPS: ReadonlySet<string> = new Set(['post_check', 'deploy', 'smoke', 'rollback']);

/** Null for tickets that are not on the way anywhere (cancelled, or an unknown state). */
export function position(
  issue: BoardIssueDTO,
  o: PipelineOverview | null,
  meta: RuntimeInfo,
  completed: ReadonlySet<string>,
  /** Identifiers of finished tickets, so a dependency on one no longer counts. */
  finished: ReadonlySet<string> = new Set(),
): Position | null {
  const agents = o?.agents ?? [];
  const live = liveFor(o, issue.id);
  const names = live.map((s) => stepName(s.step, agents)).join(', ');
  const p = issue.pipeline;

  if (issue.state === meta.backlog_state)
    return { lane: 'backlog', state: 'rest', note: 'Not assigned yet' };
  if (completed.has(issue.state)) {
    if (p?.merged && !p.released)
      return live.length > 0
        ? { lane: 'release', state: 'live', note: `${names} at work` }
        : { lane: 'release', state: 'queued', note: 'Merged, release steps are next' };
    return { lane: 'done', state: 'rest', note: 'Done' };
  }
  if (meta.terminal_states.includes(issue.state)) return null;

  if (issue.status === 'running')
    return { lane: 'implement', state: 'live', note: 'Being implemented' };
  if (issue.status === 'blocked')
    return { lane: 'implement', state: 'you', note: issue.held ?? 'The agent needs you' };

  if (issue.state === meta.review_state) {
    if (live.length > 0) {
      const inCheck = live.some((s) => s.step === 'check');
      return { lane: inCheck ? 'check' : 'review', state: 'live', note: `${names} at work` };
    }
    if (issue.held) {
      const failed = p?.steps.findLast((s) => s.status === 'failed' || s.status === 'error');
      const lane = failed ? laneOf(failed.step, agents) : 'merge';
      return { lane, state: 'you', note: issue.held };
    }
    if (!p) return { lane: 'merge', state: 'you', note: 'Ready for your review' };
    if (p.passed)
      return { lane: 'merge', state: 'you', note: 'All checks passed, accept to merge' };
    const checked = p.steps.some((s) => s.step === 'check' && s.status !== 'error');
    return {
      lane: checked ? 'review' : 'check',
      state: 'queued',
      note: `Waiting for ${checked ? 'reviewers' : 'the checks'}`,
    };
  }

  if (issue.held) return { lane: 'implement', state: 'you', note: issue.held };
  const blockers = issue.blocked_by.filter((b) => !finished.has(b));
  if (blockers.length > 0 && issue.status === 'idle')
    return { lane: 'implement', state: 'queued', note: `Waits for ${blockers.join(', ')}` };
  if (issue.status === 'retrying')
    return { lane: 'implement', state: 'queued', note: 'Retrying shortly' };
  return {
    lane: 'implement',
    state: 'queued',
    note: p && p.reworks > 0 ? 'Sent back, waiting for the implementer' : 'Waiting for an agent',
  };
}

function laneOf(step: string, agents: readonly PipelineAgentInfo[]): Lane {
  if (step === 'check' || step === 'merge_conflict') return 'check';
  if (RELEASE_STEPS.has(step)) return 'release';
  const phase = agents.find((a) => a.id === step)?.phase;
  return phase === 'release' ? 'release' : phase === 'review' ? 'review' : 'merge';
}

export interface Placed {
  issue: BoardIssueDTO;
  at: Position;
}

/** Every ticket of the board with its position. */
export function placeAll(
  board: BoardData,
  o: PipelineOverview | null,
  meta: RuntimeInfo,
): Map<string, Placed> {
  const completed = new Set(board.states.filter((s) => s.type === 'completed').map((s) => s.name));
  const finished = new Set(
    [...completed].flatMap((name) => (board.columns[name] ?? []).map((i) => i.identifier)),
  );
  const out = new Map<string, Placed>();
  for (const list of Object.values(board.columns))
    for (const issue of list) {
      const at = position(issue, o, meta, completed, finished);
      if (at) out.set(issue.id, { issue, at });
    }
  return out;
}
