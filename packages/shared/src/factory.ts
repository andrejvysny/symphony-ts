import type { ErrorCategory } from './errors.js';
import type { IssueComplexity, IssueUsage } from './issue.js';

/**
 * Lifecycle of a factory run: one specification file driven to verified, integrated code.
 *
 *   planning → awaiting_approval → materializing → running → auditing → completed
 *                                       ▲                        │
 *                                       └── gap tickets ─────────┘ (or needs_attention)
 *
 * Every non-final status is LEVEL-triggered: the controller derives the next step from the persisted
 * run + the tickets on each poll, so a crash or restart at any point simply resumes.
 */
export type FactoryStatus =
  | 'planning'
  | 'awaiting_approval'
  | 'materializing'
  | 'running'
  | 'auditing'
  | 'completed'
  | 'needs_attention'
  | 'failed'
  | 'cancelled';

/** One testable statement extracted from the specification. */
export interface FactoryRequirement {
  id: string;
  text: string;
}

/** A ticket proposed by the planner (or by an audit, to close a gap). `key` is unique in the run. */
export interface FactoryTicketPlan {
  key: string;
  title: string;
  description: string;
  /** Observable, checkable conditions the independent verifier judges one by one. */
  acceptance: string[];
  /** Requirement ids this ticket (partly) delivers. */
  requirementIds: string[];
  /** Keys of tickets that must be integrated first. */
  blockedBy: string[];
  complexity: IssueComplexity;
}

export interface FactoryPlan {
  summary: string;
  requirements: FactoryRequirement[];
  /** Requirements deliberately not planned, each with the reason (shown to the operator). */
  outOfScope: Array<{ requirementId: string; reason: string }>;
  /** Decisions the planner made where the spec was silent or ambiguous. */
  assumptions: string[];
  tickets: FactoryTicketPlan[];
}

export type RequirementStatus = 'met' | 'partial' | 'unmet';

/** The verdict of one whole-spec audit against the integrated code. */
export interface FactoryAudit {
  round: number;
  at: string;
  /** Result of the deterministic gate on the integrated base; null when none is configured. */
  gatePassed: boolean | null;
  requirements: Array<{ requirementId: string; status: RequirementStatus; evidence: string }>;
  summary: string;
}

export interface FactoryRun {
  runId: string;
  status: FactoryStatus;
  /** Display name of the spec (its file name). */
  specName: string;
  /** sha256 of the snapshot the run works from; later edits to the file do not affect the run. */
  specHash: string;
  /** Absolute path of the snapshot, readable by the agents; empty for in-memory trackers. */
  specPath: string;
  /** Skip the operator's plan approval. */
  autoApprove: boolean;
  plan?: FactoryPlan;
  /** Plan keys already turned into tickets, so one the operator deletes is never re-created. */
  materialized: string[];
  audits: FactoryAudit[];
  /** Gap rounds spent since the run started or was last resumed (bounded by `max_audit_rounds`). */
  gapRounds: number;
  /** Operator or budget stop: nothing new starts until resumed. Orthogonal to `status`. */
  paused?: { reason: string; at: string };
  /** Why the run cannot progress on its own right now (e.g. a held ticket). Clears itself. */
  attention?: string;
  /** Consecutive infrastructure failures of the current stage (planning/audit). */
  stageFailures: number;
  /** Spend of the factory's own agents (planner, verifiers, auditor); tickets carry their own. */
  usage?: IssueUsage;
  /** Branch in the source repo the finished work was delivered to (worktree mode). */
  deliveredBranch?: string;
  error?: string;
  errorCategory?: ErrorCategory;
  createdAt: string;
  updatedAt: string;
}

/** Factory metadata carried by a ticket. Its presence is what puts the ticket under the factory. */
export interface IssueFactory {
  runId: string;
  key: string;
  acceptance: string[];
  requirementIds: string[];
  specPath: string;
  /** Verifications that sent the ticket back to an implementer. */
  reworkRounds: number;
  /** Consecutive verifier infrastructure failures (not judgements of the work). */
  verifyFailures: number;
  /** What the last failed verification found; rendered into the next implementation prompt. */
  findings?: string;
  /** Passed verification and is waiting for a human accept (`factory.auto_accept: false`). */
  verified?: boolean;
}

/** A run's tickets and live agents, for the dashboard and CLI. */
export interface FactoryDetail {
  run: FactoryRun;
  tickets: Array<{
    key: string;
    id: string;
    identifier: string;
    title: string;
    state: string;
    blockedBy: string[];
    reworkRounds: number;
    verified: boolean;
    held: string | null;
    costUsd: number;
  }>;
  /** Planner, verifiers and auditor at work now; `key` addresses the live log. */
  stages: Array<{ key: string; kind: 'plan' | 'verify' | 'audit'; issueId?: string }>;
  costUsd: number;
  /** Nothing more happens until the operator acts on `run.attention`. */
  stuck: boolean;
}

/** Statuses in which a run still has work of its own to do. */
export const FACTORY_ACTIVE_STATUSES: readonly FactoryStatus[] = [
  'planning',
  'awaiting_approval',
  'materializing',
  'running',
  'auditing',
];
