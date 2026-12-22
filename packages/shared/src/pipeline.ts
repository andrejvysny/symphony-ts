/**
 * What happens to a ticket after its implementer says "done". Two gates:
 *
 *   implement → check → reviewers → merge → release (post-merge check, review, deploy, smoke test)
 *       ▲          │         │
 *       └── rework ┴─────────┘
 *
 * Like a factory run, a ticket's pipeline is level-triggered: the next step follows from the
 * persisted records, so a restart at any point resumes.
 */

/** Pipeline steps that are not agents. Every other step name is the id of the agent that did it. */
export const PIPELINE_STEPS = [
  'check',
  'merge',
  'post_check',
  'deploy',
  'smoke',
  'rollback',
] as const;

export type StageStatus = 'passed' | 'failed' | 'error' | 'skipped';

/** One finished step, as shown in the ticket's history. */
export interface StageRecord {
  /** One of {@link PIPELINE_STEPS} or an agent id. */
  step: string;
  /** The implementation attempt it judged, from 1. */
  round: number;
  /** `failed` judged the work and rejected it; `error` could not judge it. */
  status: StageStatus;
  /** Markdown report: what was observed, or what has to be fixed. */
  report: string;
  startedAt: string;
  endedAt: string;
  costUsd?: number;
}

/** Quality state of a ticket. Present once an implementer was dispatched with the pipeline on. */
export interface IssuePipeline {
  round: number;
  /** Rejections so far, bounded by `pipeline.max_rework_rounds`. */
  reworks: number;
  /** Newest last; the oldest are dropped. */
  records: StageRecord[];
  /** Consecutive infrastructure failures (not judgements of the work). */
  failures: number;
  /** What the last round found; rendered into the next implementation prompt. */
  findings?: string;
  /** Every gate-1 step passed; waiting for the merge (or for a human accept). */
  passed?: boolean;
  /** single_dir: the commit the work started from, since there is no branch to diff. */
  since?: string;
  /** Branch the change is compared with; null in single_dir. */
  base?: string | null;
  /** Spend of the pipeline's agents on this ticket (the implementer's is in `usage`). */
  costUsd: number;
  mergedAt?: string;
  /** Other merged tickets this ticket's release covers. */
  covers?: string[];
  /** The post-merge gate is finished, whatever its outcome. */
  releasedAt?: string;
}

/** When an agent works: before the merge, after it, only when needed, or on whole factory runs. */
export type AgentPhase = 'build' | 'review' | 'release' | 'factory';

/** An agent of the pipeline as the operator sees it. */
export interface PipelineAgentInfo {
  id: string;
  name: string;
  description: string;
  phase: AgentPhase;
  enabled: boolean;
  /** False for the agents nothing works without (implementer, planner). */
  optional: boolean;
  /** Defined by the operator, so it can be removed. */
  custom: boolean;
  model: string | null;
  effort: string | null;
  instructions: string | null;
}

/** An agent (or command) at work now; `key` addresses its live log. */
export interface LiveStage {
  key: string;
  /** Agent id or step name. */
  step: string;
  /** The ticket it works on; null for a factory run's planner and auditor. */
  issueId: string | null;
  identifier: string;
  startedAt: string;
}

export interface PipelineMetrics {
  /** Tickets merged through the pipeline. */
  merged: number;
  /** Of those, how many needed no rework. */
  firstPass: number;
  reworks: number;
  /** Average total spend (implementer + pipeline) per merged ticket; null without data. */
  avgCostUsd: number | null;
  /** Tickets now waiting for the operator (held, or passed and not accepted). */
  waiting: number;
  /** Rejections by step, most frequent first. */
  rejections: Array<{ step: string; count: number }>;
}

/** Everything the pipeline view needs beyond the board. */
export interface PipelineOverview {
  /** Why the pipeline cannot run here (wrong backend, states, …); null when it can. */
  unavailable: string | null;
  settings: {
    board_tickets: boolean;
    auto_accept: boolean;
    check_command: string | null;
    max_rework_rounds: number;
    max_ticket_cost_usd: number | null;
    post_merge_check: boolean;
    deploy_command: string | null;
    smoke_command: string | null;
    rollback_command: string | null;
    preview: { start: string; url: string } | null;
  };
  agents: PipelineAgentInfo[];
  live: LiveStage[];
  metrics: PipelineMetrics;
}

export function newPipeline(): IssuePipeline {
  return { round: 1, reworks: 0, records: [], failures: 0, costUsd: 0 };
}

/** The latest record of a step in the current round. */
export function stepRecord(p: IssuePipeline, step: string): StageRecord | undefined {
  return p.records.findLast((r) => r.step === step && r.round === p.round);
}
