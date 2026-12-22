/**
 * Wire DTOs for the MULTI-PROJECT dashboard contract (`ProjectSource` + `DashboardHost`).
 *
 * THE single definition of every dashboard wire shape — `dashboard/shared.ts`, the per-project and
 * host halves of the contract, and the API routes all import from here.
 */

import type {
  AgentEffort,
  IssueComplexity,
  IssuePipeline,
  IssuePlan,
  PlanStatus,
  StageStatus,
} from '@symphony/shared';
import type { ProjectStatus } from '../host/project-runtime.js';

// ---- board ----

export interface BoardStateDTO {
  id: string;
  name: string;
  type: string;
  position: number;
  color?: string;
}

export type IssueStatus = 'running' | 'blocked' | 'retrying' | 'paused' | 'idle';

export interface BoardIssueDTO {
  id: string;
  identifier: string;
  title: string;
  state: string;
  priority: number | null;
  type: string | null;
  /** Sequence dispatch order (lower = earlier); null = unranked. Drives within-lane card order. */
  rank: number | null;
  /** Identifiers of the tickets this one is blocked by (sequencing deps); empty when none. */
  blocked_by: string[];
  labels: string[];
  url: string | null;
  status: IssueStatus;
  createdAt: string | null;
  updatedAt: string | null;
  /** Plan-mode status for the card badge (planning / awaiting_input / ready / approved); null = no plan. */
  plan_status: PlanStatus | null;
  /** Why the ticket waits for the operator (terminated, blocked, rejected too often); null if not. */
  held: string | null;
  /** Checks and reviews of the current attempt; null before an implementer was assigned. */
  pipeline: BoardPipelineDTO | null;
}

/** A ticket's pipeline state without the reports, small enough for every card. */
export interface BoardPipelineDTO {
  round: number;
  reworks: number;
  /** Finished steps of the current round, oldest first. */
  steps: Array<{ step: string; status: StageStatus }>;
  passed: boolean;
  merged: boolean;
  released: boolean;
}

export interface BoardData {
  states: BoardStateDTO[];
  /** Issues grouped by state name (one key per state, plus any unknown states found). */
  columns: Record<string, BoardIssueDTO[]>;
}

// ---- issue detail ----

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

/** Full ticket detail for the dashboard detail view: issue + history + comments + live status. */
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
  /** Token/cost usage for the task: live counts while running, else the persisted total; null when none. */
  usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    /** Prompt-cache read/write tokens (reported separately — not part of input/total). */
    cache_read_tokens: number;
    cache_creation_tokens: number;
    cost_usd: number | null;
  } | null;
  /** Absolute path of the issue's git worktree when it exists on disk (for "Open in VS Code");
   *  null for issues that have never run (no worktree yet) or after terminal cleanup. */
  worktree_path: string | null;
  /** Plan-mode artifact (generated plan + Q&A + comments); null until a plan run starts. */
  plan: IssuePlan | null;
  held: string | null;
  /** Every check and review so far, with its report. */
  pipeline: IssuePipeline | null;
  /** Address of the application started from this ticket's work, while it runs. */
  preview_url: string | null;
}

// ---- ticket writes ----

export interface CreateTicketFile {
  filename: string;
  contentType: string;
  data: Buffer;
}

export interface CreateTicketInput {
  title: string;
  description?: string;
  stateId?: string;
  files?: CreateTicketFile[];
  /** Per-task agent overrides (fall back to the global agent config). */
  model?: string;
  effort?: AgentEffort;
  complexity?: IssueComplexity;
}

/** Operator edits from the dashboard ticket modal. `labels` are names (resolved to ids here). */
export interface IssueEditInput {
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

// ---- project registry writes ----

export interface CreateProjectInput {
  name: string;
  identifier: string;
  repo: string;
  /** Per-project Claude account: CLAUDE_CONFIG_DIR (e.g. ~/.claude-personal). */
  config_dir?: string;
  /** Advanced escape hatch: extra agent env (tokens, etc.). Usually set via WORKFLOW.md. */
  env?: Record<string, string>;
  /** Optional local dev-server the dashboard can Start/Stop (`start` required; `stop`/`url` optional). */
  dev_server?: { start: string; stop?: string; url?: string };
}

/** Operator edits to a registered project from the manage-projects modal. */
export interface UpdateProjectInput {
  /** Rename the human-readable name (the `project_id` key is immutable). */
  name?: string;
  /** Re-point the git repo folder; reopens the project when it is open. */
  repo?: string;
  /** Set the per-project Claude account (CLAUDE_CONFIG_DIR); '' clears it (inherit the global default). */
  config_dir?: string;
  /** Advanced: replace the per-project agent env; empty object clears it. */
  env?: Record<string, string>;
  /** Configure the local dev-server; null clears it. `start` is required when setting. */
  dev_server?: { start: string; stop?: string; url?: string } | null;
}

// ---- settings ----

/** Runtime preferences exposed by the settings screen (curated subset of the config). */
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
    /** Global Claude account dir (CLAUDE_CONFIG_DIR) for agent runs, e.g. `~/.claude-personal`;
     *  null = the default `~/.claude`. A project's `config_dir` overrides it. */
    config_dir: string | null;
  };
  polling: { interval_ms: number };
  workspace: { branch_prefix: string; mode: string; merge_on_accept: boolean };
  /** Plan-mode settings (the read-only "Plan" track). */
  plan: { qa_mode: string };
}

export interface SettingsAgentPatch {
  backend?: string;
  model?: string | null;
  permission_mode?: string;
  max_turns?: number;
  max_continuations?: number;
  max_concurrent_agents?: number;
  max_concurrent_plans?: number;
  max_retry_backoff_ms?: number;
  turn_timeout_ms?: number;
  stall_timeout_ms?: number;
  tmux?: boolean;
  max_budget_usd?: number | null;
  /** Global CLAUDE_CONFIG_DIR; null clears it (back to the default `~/.claude`). */
  config_dir?: string | null;
}

export interface SettingsPatch {
  agent?: SettingsAgentPatch;
  polling?: { interval_ms?: number };
  workspace?: { branch_prefix?: string; mode?: string; merge_on_accept?: boolean };
  plan?: { qa_mode?: string };
}

// ---- projects ----

/** The dev-server row shape shared by every project DTO (`null` = not configured). */
export type ProjectDevServerDTO = { start: string; stop: string | null; url: string | null } | null;

/** What ONE open project can currently do. `open` is the runtime's own liveness. */
export interface ProjectCapabilities {
  /** The runtime is up (`running`/`draining`); false for a parked (`error`) or closing project. */
  open: boolean;
  board: boolean;
  write: boolean;
  /** Sequence (ordering) runs: claude-sdk + an order store + `order.enabled`. */
  order: boolean;
  /** A dev-server `start` command is configured AND this runtime owns a dev-server manager. */
  dev_server: boolean;
  /** Factory runs (specification → verified code) can be started here. */
  factory: boolean;
  /** Plan mode: claude-sdk + a tracker plan store. */
  plan: boolean;
}

/** What the HOST can do (project-independent). `multi_project` marks the v2 contract. */
export interface HostCapabilities {
  projects: boolean;
  settings: boolean;
  usage_limits: boolean;
  multi_project: true;
}

/** One project's live counters — snapshot-only (no tracker I/O), safe to poll or push. */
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
  /** Factory planner/verifier/auditor sessions in flight. */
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

/** Server-sent events the dashboard listens to. `board_changed` is debounced per project. */
export type DashboardEvent =
  | {
      type: 'board_changed';
      project_id: string;
      counts: {
        running: number;
        blocked: number;
        retrying: number;
        paused: number;
        merge_failures: number;
      };
    }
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
    }
  | { type: 'settings_changed' }
  | { type: 'dev_server_changed'; project_id: string; running: boolean };

/**
 * One row of the projects list. Replaces the single-project `ProjectDTO.active` flag with the
 * runtime's `open`/`status`, and carries the live counters the switcher renders.
 */
export interface MultiProjectDTO {
  project_id: string;
  name: string;
  /** Registry repo (an OPEN project reports its resolved path); null when unknown. */
  repo: string | null;
  /** Absolute, `~`-expanded repo path for an "open folder" link; null when unknown. */
  repo_path: string | null;
  identifier: string;
  /** Present in the global WORKFLOW.md `projects` registry. */
  registered: boolean;
  open: boolean;
  status: ProjectStatus | null;
  last_error: string | null;
  started_at: string | null;
  /** Per-project Claude account (CLAUDE_CONFIG_DIR); null = inherits the global default. */
  config_dir: string | null;
  dev_server: ProjectDevServerDTO;
  dev_server_running: boolean;
  /** Live counters; null for a project that isn't open. */
  counts: { running: number; blocked: number } | null;
}

export interface ProjectsListDTO {
  projects: MultiProjectDTO[];
}
