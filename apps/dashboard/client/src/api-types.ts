/**
 * Wire DTOs for the dashboard API (v2, multi-project).
 *
 * Kept separate from the fetch clients in `api.ts` so the type surface stays readable and every
 * component can `import type { … } from './api.js'` (which re-exports this module verbatim).
 */

import type {
  BoardPipelineDTO,
  IssuePipeline,
  LiveStage,
  PipelineAgentInfo,
  PipelineMetrics,
  PipelineOverview,
  StageRecord,
  StageStatus,
} from '@symphony/core';

// The pipeline types are the server's own (type-only, so nothing of it is bundled).
export type {
  BoardPipelineDTO,
  IssuePipeline,
  LiveStage,
  PipelineAgentInfo,
  PipelineMetrics,
  PipelineOverview,
  StageRecord,
  StageStatus,
};

export interface BoardStateDTO {
  id: string;
  name: string;
  type: string;
  position: number;
  color?: string;
}
export type IssueStatus = 'running' | 'blocked' | 'retrying' | 'paused' | 'idle';

// ---- plan mode ----
export type PlanStatus = 'queued' | 'planning' | 'awaiting_input' | 'ready' | 'approved' | 'failed';
export interface PlanQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}
export interface PlanQuestion {
  id: string;
  header: string;
  question: string;
  options?: PlanQuestionOption[];
  multiSelect: boolean;
}
export interface PlanAsk {
  id: string;
  at: string;
  questions: PlanQuestion[];
  answers?: Record<string, string | string[]>;
  answeredAt?: string;
}
export interface PlanTextAnchor {
  exact: string;
  prefix?: string;
  suffix?: string;
}
export interface PlanComment {
  id: string;
  at: string;
  anchor: PlanTextAnchor;
  body: string;
  resolved: boolean;
  author: 'operator' | 'agent';
}
export interface PlanDTO {
  status: PlanStatus;
  markdown?: string;
  editedByUser?: boolean;
  sessionId?: string;
  pendingAsk?: PlanAsk | null;
  qa: PlanAsk[];
  comments: PlanComment[];
  revision: number;
  /** The planning agent's complexity rating (applied to the issue on approval when unset there). */
  suggestedComplexity?: IssueComplexity;
  /** Why the last plan run failed (set when status is 'failed'); shown in the UI. */
  error?: string;
  /** Classified failure category (e.g. 'auth_required') for a tailored hint. */
  errorCategory?: string;
  createdAt: string;
  updatedAt: string;
}

/** Lifecycle of a Sequence ordering run (mirrors @symphony/shared OrderStatus). */
export type OrderStatus =
  | 'queued'
  | 'ordering'
  | 'awaiting_input'
  | 'ready'
  | 'approved'
  | 'failed';

/** A selected ticket snapshotted into an order run. */
export interface OrderTicketRefDTO {
  id: string;
  identifier: string;
  title: string;
}

/** One ticket's place in the proposed sequence. */
export interface OrderProposalTicketDTO {
  id: string;
  blockedBy: string[];
  rationale: string;
}

/** The agent's (or operator-edited) proposed ordering for the selected subset. */
export interface OrderProposalDTO {
  order: string[];
  tickets: OrderProposalTicketDTO[];
  summary: string;
  editedByUser?: boolean;
}

/** A Sequence ordering run artifact (mirrors @symphony/shared OrderRun). */
export interface OrderDTO {
  runId: string;
  status: OrderStatus;
  selected: OrderTicketRefDTO[];
  customInstructions?: string;
  proposal?: OrderProposalDTO;
  sessionId?: string;
  pendingAsk?: PlanAsk | null;
  qa: PlanAsk[];
  revision: number;
  /** On approve: true → queued to the entry lane; false → committed but kept in Backlog. */
  released?: boolean;
  error?: string;
  errorCategory?: string;
  createdAt: string;
  updatedAt: string;
}

/** A factory run (mirrors @symphony/shared FactoryRun, as far as the UI shows it). */
export interface FactoryRunDTO {
  runId: string;
  status:
    | 'planning'
    | 'awaiting_approval'
    | 'materializing'
    | 'running'
    | 'auditing'
    | 'completed'
    | 'needs_attention'
    | 'failed'
    | 'cancelled';
  specName: string;
  plan?: {
    summary: string;
    requirements: Array<{ id: string; text: string }>;
    outOfScope: Array<{ requirementId: string; reason: string }>;
    assumptions: string[];
    tickets: Array<{
      key: string;
      title: string;
      acceptance: string[];
      requirementIds: string[];
      blockedBy: string[];
      complexity: string;
    }>;
  };
  audits: Array<{
    round: number;
    gatePassed: boolean | null;
    requirements: Array<{ requirementId: string; status: string; evidence: string }>;
    summary: string;
  }>;
  paused?: { reason: string; at: string };
  attention?: string;
  deliveredBranch?: string;
  error?: string;
  createdAt: string;
}

export interface FactoryDetailDTO {
  run: FactoryRunDTO;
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
  /** The run's agents at work now. */
  stages: LiveStage[];
  costUsd: number;
  /** Nothing more happens until the operator acts on `run.attention`. */
  stuck: boolean;
}

export type FactoryAction = 'approve' | 'pause' | 'resume' | 'cancel';
export type FactoryResultDTO = { ok: true; run: FactoryRunDTO } | { ok: false; error: string };

/** Ticket types offered in the UI (the breadcrumb badge); kept in sync with the server validator. */
export const ISSUE_TYPES = ['bug', 'feature', 'task', 'enhancement', 'chore', 'docs'] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];

export interface BoardIssueDTO {
  id: string;
  identifier: string;
  title: string;
  state: string;
  priority: number | null;
  type: string | null;
  /** Sequence dispatch order (lower = earlier); null = unranked. */
  rank: number | null;
  /** Identifiers of the tickets this one is blocked by (sequencing deps); empty when none. */
  blocked_by: string[];
  labels: string[];
  url: string | null;
  status: IssueStatus;
  createdAt: string | null;
  updatedAt: string | null;
  /** Plan-mode status for the card badge; null when the ticket has no plan. */
  plan_status: PlanStatus | null;
  /** Why the pipeline will not continue without the operator; null when it is not held. */
  held: string | null;
  /** Checks and reviews of the current attempt; null before an implementer was assigned. */
  pipeline: BoardPipelineDTO | null;
}
export interface BoardData {
  states: BoardStateDTO[];
  columns: Record<string, BoardIssueDTO[]>;
}
export interface IssueActivityDTO {
  at: string;
  field: string | null;
  verb: string;
  oldValue: string | null;
  newValue: string | null;
}
export interface IssueCommentDTO {
  at: string;
  body: string;
}
export interface IssueDetailDTO {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  state: string;
  priority: number | null;
  type: string | null;
  /** Sequence dispatch order (lower = earlier); null = unranked. */
  rank: number | null;
  /** Identifiers of the tickets this one is blocked by (sequencing deps); empty when none. */
  blocked_by: string[];
  labels: string[];
  url: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  status: IssueStatus;
  activity: IssueActivityDTO[];
  comments: IssueCommentDTO[];
  /** Attachment records persisted on the issue (asset url + title + optional size/contentType). */
  attachments: Array<{ url: string; title: string; size?: number; contentType?: string }>;
  /** Per-task agent overrides (null = inherit the global agent config). */
  model: string | null;
  effort: AgentEffort | null;
  complexity: IssueComplexity | null;
  /** Token/cost usage for the task: live while running, else persisted; null when none. */
  usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    /** Prompt-cache read/write tokens (reported separately — not part of input/total). */
    cache_read_tokens: number;
    cache_creation_tokens: number;
    cost_usd: number | null;
  } | null;
  /** Absolute worktree path when it exists on disk (for "Open in VS Code"); null otherwise. */
  worktree_path: string | null;
  /** Plan-mode artifact (generated plan + Q&A + comments); null until a plan run starts. */
  plan: PlanDTO | null;
  held: string | null;
  /** Every finished check and review, with its report. */
  pipeline: IssuePipeline | null;
  /** Address of the ticket's running preview. */
  preview_url: string | null;
}
export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  activeForm?: string;
}
export interface SessionInfo {
  /** Addresses the session; for a reviewer it is a stage key, not a ticket id. */
  issue_id: string;
  /** The ticket it works on; null for a factory run's planner and auditor. */
  subject_issue_id: string | null;
  /** Agent id: `implementer`, `security`, … */
  role: string;
  issue_identifier: string;
  state: string;
  session_id: string | null;
  tmux_session: string | null;
  pid: number | null;
  backend: string;
  started_at: string;
  last_event: string | null;
  last_event_at: string | null;
  last_action: string | null;
  turn_count: number;
  continuation_count: number;
  workspace_path: string | null;
  tokens: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    /** Prompt-cache read/write tokens (reported separately — not part of input/total). */
    cache_read_tokens: number;
    cache_creation_tokens: number;
    cost_usd: number;
  };
  /** The agent's own plan: its latest TodoWrite todo list (null until it writes one). */
  todos: TodoItem[] | null;
  /** Compact progress over `todos` (completed/total); null when the agent has no todos. */
  todo_progress: { done: number; total: number } | null;
}

export interface RuntimeInfo {
  backend: string;
  branch_prefix: string;
  max_concurrent_agents: number;
  max_concurrent_plans: number;
  poll_interval_ms: number;
  max_turns: number;
  max_continuations: number;
  stall_timeout_ms: number;
  /** Workflow state classification (state names) for resolving review/rework/terminal targets. */
  active_states: string[];
  terminal_states: string[];
  review_state: string;
  backlog_state: string;
  in_progress_state: string;
  workspace_mode: string;
}
export interface LabelInfo {
  id: string;
  name: string;
}
/** Reasoning-effort level for the coding agent (maps to the SDK `effort` option). */
export type AgentEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
/** Per-task complexity rating selecting the agent profile (effort + verification depth). */
export type IssueComplexity = 'simple' | 'standard' | 'complex';

export interface IssueEdit {
  title?: string;
  description?: string;
  priority?: number | null;
  /** Ticket type (bug/feature/…); empty string clears it. */
  type?: string;
  labels?: string[];
  /** Per-task agent overrides; null clears back to the global agent config. */
  model?: string | null;
  effort?: AgentEffort | null;
  complexity?: IssueComplexity | null;
}

export interface SnapshotBlocked {
  issue_id: string;
  issue_identifier: string;
  reason: string;
  blocked_at: string;
}
export interface SnapshotRetry {
  issue_id: string;
  issue_identifier: string;
  attempt: number;
  delay_type: string;
  due_at: string;
  error: string | null;
}
export interface SnapshotMergeFailure {
  issue_id: string;
  issue_identifier: string;
  reason: string;
  at: string;
}
/** Run-wide cumulative token/cost/time totals (named codex_totals for legacy reasons). */
export interface CodexTotals {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  /** Prompt-cache read/write tokens (reported separately — not part of input/total). */
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd: number;
  seconds_running: number;
}
export interface StateSnapshot {
  counts: {
    running: number;
    claimed: number;
    blocked: number;
    retrying: number;
    completed: number;
    paused: number;
  };
  paused: string[];
  blocked: SnapshotBlocked[];
  retrying: SnapshotRetry[];
  /** Issues whose auto-merge on accept hit a conflict (worktree mode); branch preserved. */
  merge_failures?: SnapshotMergeFailure[];
  /** Set while the Claude usage limit is exhausted: when dispatch continues (ISO). */
  usage_limited_until?: string | null;
  /** Cumulative token/cost/time totals across the run. */
  codex_totals: CodexTotals;
}

// ---- capabilities (host-wide vs per-project) ----

/** What the HOST can do, independent of any project (`GET /api/v1/capabilities`). */
export interface HostCapabilities {
  /** The project registry is available (file tracker with a data root) → show the switcher. */
  projects: boolean;
  settings: boolean;
  /** Top-bar Claude usage-limit gauge is available (Claude backend + opt-in flag). */
  usage_limits: boolean;
  /** Marks the v2 contract; always true on a multi-project server. */
  multi_project: true;
}

/** What ONE open project can do (`GET /api/v1/projects/:id/capabilities`). */
export interface ProjectCapabilities {
  /** The runtime is up (`running`/`draining`); false for a parked or closing project. */
  open: boolean;
  board: boolean;
  write: boolean;
  /** Sequence (ordering) feature is available → show the tab. */
  order: boolean;
  /** A dev-server `start` command is configured → show the top-bar dev-server controls. */
  dev_server: boolean;
  /** Factory runs (specification → verified code) → show the tab. */
  factory: boolean;
  /** Plan mode (claude-sdk + a tracker plan store). */
  plan: boolean;
}

/** Server identity (`GET /api/v1/system`) — a changed `server_id` means "resync from scratch". */
export interface SystemInfo {
  api_version: number;
  server_version: string;
  node?: string;
  uptime_s?: number;
}

/** State of one project's local dev-server process. */
export interface DevServerStatus {
  configured: boolean;
  running: boolean;
  pid?: number;
  url?: string;
  command?: string;
  startedAt?: number;
  lastExitCode?: number | null;
  lastError?: string;
}

/** One Claude subscription usage window (5h / weekly), percent consumed + reset time. */
export interface UsageWindow {
  utilization: number;
  resetsAt: string;
}
export type ClaudeUsageLimits =
  | { available: false; reason: string }
  | {
      available: true;
      fiveHour: UsageWindow;
      sevenDay: UsageWindow;
      sevenDayOpus?: UsageWindow;
      sevenDaySonnet?: UsageWindow;
      fetchedAt: string;
    };

// ---- projects (registry rows + lifecycle) ----

/** Lifecycle phase of an open project's runtime; null when it isn't open. */
export type ProjectStatus = 'starting' | 'running' | 'draining' | 'closed' | 'error';

export interface ProjectDevServerDTO {
  start: string;
  stop: string | null;
  url: string | null;
}

/** One row of `GET /api/v1/projects`. There is no "active" project any more — only open/closed. */
export interface ProjectDTO {
  project_id: string;
  name: string;
  /** Registry repo (an OPEN project reports its resolved path); null when unknown. */
  repo: string | null;
  /** Absolute, ~-expanded repo path for an "open folder" link; null when unknown. */
  repo_path: string | null;
  identifier: string;
  /** Present in the global WORKFLOW.md `projects` registry. */
  registered: boolean;
  /** A live runtime exists — agents can run for this project. */
  open: boolean;
  status: ProjectStatus | null;
  last_error: string | null;
  started_at: string | null;
  /** Per-project Claude account (CLAUDE_CONFIG_DIR); null → inherits the global default. */
  config_dir: string | null;
  /** Local dev-server the dashboard can start/stop; null when not configured. */
  dev_server: ProjectDevServerDTO | null;
  dev_server_running: boolean;
  /** Live counters; null for a project that isn't open. */
  counts: { running: number; blocked: number } | null;
}
export interface ProjectsDTO {
  projects: ProjectDTO[];
}

export interface CreateProjectInput {
  name: string;
  identifier: string;
  repo: string;
  config_dir?: string;
  dev_server?: { start: string; stop?: string; url?: string };
  /** Open the project right after registering it (default in the UI). */
  open?: boolean;
}
export interface UpdateProjectInput {
  name?: string;
  repo?: string;
  config_dir?: string;
  dev_server?: { start: string; stop?: string; url?: string } | null;
}

// ---- activity (the host-wide badge) ----

/** One project's live counters — snapshot-only, safe to poll or push. */
export interface ProjectActivity {
  project_id: string;
  open: boolean;
  status: ProjectStatus | null;
  last_error: string | null;
  running: number;
  blocked: number;
  retrying: number;
  paused: number;
  merge_failures: number;
  plan_running: number;
  order_running: number;
  factory_running: number;
  dev_server_running: boolean;
  running_issues: Array<{ issue_id: string; identifier: string; started_at: string }>;
}

/** The host-wide activity badge: the shared slot budget plus a row per open project. */
export interface ActivityDTO {
  global: {
    running: number;
    slots_free: number;
    max_concurrent_agents: number;
    blocked: number;
    open_projects: number;
  };
  projects: ProjectActivity[];
}

// ---- SSE v2 ----

export interface BoardChangedCounts {
  running: number;
  blocked: number;
  retrying: number;
  paused: number;
  merge_failures: number;
}

/** The `hello` frame (named SSE event) every stream opens with. */
export interface HelloEvent {
  type: 'hello';
  server_id: string;
  api_version: number;
  seq: number;
  activity: ActivityDTO;
}

/** Plain (unnamed) SSE messages, each stamped with a process-monotonic `seq`. */
export type DashboardEvent =
  | { type: 'board_changed'; project_id: string; counts: BoardChangedCounts; seq: number }
  | {
      type:
        | 'project_opened'
        | 'project_closed'
        | 'project_created'
        | 'project_updated'
        | 'project_removed'
        | 'project_error';
      project_id: string;
      reason?: string;
      seq: number;
    }
  | { type: 'settings_changed'; seq: number }
  | { type: 'dev_server_changed'; project_id: string; running: boolean; seq: number };

// ---- settings ----

export interface SettingsDTO {
  agent: {
    backend: string;
    model: string | null;
    permission_mode: string;
    max_turns: number;
    max_continuations: number;
    max_concurrent_agents: number;
    max_concurrent_plans: number;
    max_retry_backoff_ms: number;
    turn_timeout_ms: number;
    stall_timeout_ms: number;
    tmux: boolean;
    max_budget_usd: number | null;
    /** Global Claude account dir (CLAUDE_CONFIG_DIR); null = default ~/.claude. */
    config_dir: string | null;
  };
  polling: { interval_ms: number };
  workspace: { branch_prefix: string; mode: string; merge_on_accept: boolean };
  plan: { qa_mode: string };
}
export interface SettingsPatch {
  agent?: Partial<SettingsDTO['agent']>;
  polling?: { interval_ms?: number };
  workspace?: { branch_prefix?: string; mode?: string; merge_on_accept?: boolean };
  plan?: { qa_mode?: string };
}
