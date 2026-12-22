import { z } from 'zod';
import { isBuiltinAgent } from '../pipeline/agents.js';

/**
 * Default workflow states for the Symphony custom flow (decision: custom states).
 * Lanes shown on the board: Backlog · Todo · In Progress · Human Review · Done. "Rework" and
 * "Merging" are intentionally NOT states — rework is `In Progress` + a `rework` label badge, and
 * merging is an orchestrator-side step on accept. Cancelled stays a terminal state for classification
 * but is hidden from the board.
 */
export const DEFAULT_ACTIVE_STATES = ['Todo', 'In Progress'];
export const DEFAULT_TERMINAL_STATES = ['Done', 'Closed', 'Canceled', 'Cancelled', 'Duplicate'];

export const trackerSchema = z
  .object({
    /** `file` (local per-issue JSON store, the default) or `memory` (tests). */
    kind: z.string().default('file'),
    /** `file` store root (resolved to ~/.symphony when omitted); per-project data lives under it. */
    data_root: z.string().optional(),
    /** Legacy: the single active project. Superseded by projects[].open; read only by the one-time
     *  migration. A slug naming the project's dir under `data_root`. */
    project_id: z.string().optional(),
    active_states: z.array(z.string()).default(DEFAULT_ACTIVE_STATES),
    terminal_states: z.array(z.string()).default(DEFAULT_TERMINAL_STATES),
    /** Non-active, non-terminal "park" state the agent moves an issue to for human review. */
    review_state: z.string().default('Human Review'),
    /**
     * Non-active, non-terminal lane (seeded leftmost) for tickets not yet ready to implement.
     * Human-only — the orchestrator never dispatches it. Set to `''` to disable the lane.
     */
    backlog_state: z.string().default('Backlog'),
    /**
     * State an issue is moved to the instant an agent picks it up from the entry lane (the first
     * active state), so the board shows work-in-progress immediately instead of the card lingering
     * in Todo until the agent moves it. Must be an active state. Set to `''` to disable.
     */
    in_progress_state: z.string().default('In Progress'),
  })
  .strict();

/**
 * A per-project local dev-server the dashboard can start/stop as an operator convenience.
 * `start` runs via `bash -lc`; `stop` (optional) is a custom stop command, else the started
 * process group is killed; `url` (optional) backs the dashboard's "Open" button.
 */
export const devServerSchema = z
  .object({
    start: z.string().min(1),
    stop: z.string().optional(),
    url: z.string().optional(),
  })
  .strict();

export const workspaceModes = ['single_dir', 'worktree'] as const;

/** Per-project concurrency ceilings — clamped AGAINST the global `agent.*` caps, never raising them. */
export const projectLimitsSchema = z
  .object({
    max_concurrent_agents: z.number().int().positive().optional(),
    max_concurrent_plans: z.number().int().positive().optional(),
  })
  .strict();

const effortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

/** Settings of one pipeline agent. An id that is not built in defines a reviewer of your own. */
export const pipelineAgentSchema = z
  .object({
    enabled: z.boolean().optional(),
    /** Falls back to `pipeline.model`, then `agent.model`. */
    model: z.string().min(1).optional(),
    effort: effortSchema.optional(),
    /** Added to the agent's prompt; required for a reviewer of your own. */
    instructions: z.string().trim().min(1).optional(),
    /** Display name of a reviewer of your own. */
    name: z.string().trim().min(1).max(40).optional(),
    /** A reviewer of your own needs to run things, instead of only reading. */
    runs_code: z.boolean().optional(),
  })
  .strict();

/**
 * What happens to a ticket after its implementer is done: checks, independent reviewers, rework,
 * merge, and what follows the merge. Every field is optional here because the same shape is used for
 * per-project overrides, where a default would hide the global value; see {@link pipelineSchema}.
 */
export const pipelineOverridesSchema = z
  .object({
    /** Run it for ordinary board tickets too, not only for those of a factory run. */
    board_tickets: z.boolean().optional(),
    /** Merge a board ticket as soon as it passes; false waits for a human accept. */
    auto_accept: z.boolean().optional(),
    /**
     * Shell command that must exit 0 before anything is merged, e.g. `pnpm build && pnpm test`. Run by
     * Symphony itself (not by an agent) in the ticket's workspace.
     */
    check_command: z.string().trim().min(1).optional(),
    check_timeout_ms: z.number().int().positive().optional(),
    /** Rejections a ticket may be reworked for before it is held for the operator. */
    max_rework_rounds: z.number().int().nonnegative().optional(),
    /** Hold a ticket once its implementer and reviewers together have cost this much. */
    max_ticket_cost_usd: z.number().positive().optional(),
    effort: effortSchema.optional(),
    /** Model for every pipeline agent without its own (falls back to `agent.model`). */
    model: z.string().min(1).optional(),
    agents: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), pipelineAgentSchema).optional(),
    /**
     * Start the application for QA and for the operator. `$PORT` is a free port, in both values and
     * in the command's environment.
     */
    preview: z
      .object({
        start: z.string().trim().min(1),
        url: z.string().trim().min(1).default('http://localhost:$PORT'),
        ready_timeout_ms: z.number().int().positive().default(60_000),
        /** An operator's preview stops by itself after this long. */
        ttl_ms: z.number().int().positive().default(3_600_000),
      })
      .strict()
      .optional(),
    /** Run `check_command` once more on the merged result. */
    post_merge_check: z.boolean().optional(),
    /** Opt-in: run on the merged result once nothing after the merge objects. */
    deploy_command: z.string().trim().min(1).optional(),
    /** Run after a deploy; a failure triggers `rollback_command` and the incident agent. */
    smoke_command: z.string().trim().min(1).optional(),
    rollback_command: z.string().trim().min(1).optional(),
  })
  .strict();

export const pipelineSchema = pipelineOverridesSchema.prefault({}).transform((p, ctx) => {
  const agents = p.agents ?? {};
  for (const [id, a] of Object.entries(agents))
    if (!isBuiltinAgent(id) && a.instructions === undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['agents', id, 'instructions'],
        message: `"${id}" is not a built-in agent, so it needs instructions`,
      });
  return {
    ...p,
    agents,
    board_tickets: p.board_tickets ?? true,
    auto_accept: p.auto_accept ?? false,
    check_timeout_ms: p.check_timeout_ms ?? 1_200_000,
    max_rework_rounds: p.max_rework_rounds ?? 3,
    effort: p.effort ?? ('high' as const),
    post_merge_check: p.post_merge_check ?? false,
  };
});

/**
 * A registered project the dashboard can switch between. A project = a `project_id` (its dir key
 * under the file store's `data_root`) plus its own git repo folder. The *active* project is the one
 * whose `project_id`/`repo` currently sit in `tracker`/`workspace`; this list is the registry the
 * dashboard's project switcher reads + appends to (via "+ New project").
 */
export const projectEntrySchema = z
  .object({
    name: z.string(),
    project_id: z.string(),
    repo: z.string(),
    /** Issue id prefix (e.g. "SYM" → SYM-1); seeds the project's meta.json on creation. */
    identifier: z.string().optional(),
    /**
     * Per-project Claude account: sets `CLAUDE_CONFIG_DIR` for this project's agent runs (selecting
     * which local Claude login/subscription/settings dir it uses, e.g. `~/.claude-personal`).
     * Overrides the global `agent.config_dir`. Note: this is NOT `agent.command` — a `claude-personal`
     * shell alias cannot be spawned; the account is selected by the env var.
     */
    config_dir: z.string().optional(),
    /** Per-project extra environment for the agent process (overrides `agent.env` per key). */
    env: z.record(z.string(), z.string()).optional(),
    /**
     * Optional local dev-server the dashboard can start/stop for this project (e.g. `npm run dev`).
     * `start` is the launch command (run via `bash -lc`); `stop` an optional custom stop command
     * (absent → the process group is killed); `url` an optional address the dashboard exposes an
     * "Open" button for (e.g. `http://localhost:5173`). Not the agent — purely an operator convenience.
     */
    dev_server: devServerSchema.optional(),
    /** The host auto-opens and keeps this project running. Replaces tracker.project_id. */
    open: z.boolean().default(false),
    /** This project's own WORKFLOW.md (overrides + Liquid body). Defaults to <repo>/WORKFLOW.md. */
    workflow: z.string().optional(),
    /** Migration pin: unset ⇒ `<global workspace.root>/<project_id>`. */
    workspace_root: z.string().optional(),
    /** Migration pin: unset ⇒ `<global logs_root>/<project_id>`. */
    logs_root: z.string().optional(),
    /** Per-project workspace mode; unset inherits the global `workspace.mode`. */
    workspace_mode: z.enum(workspaceModes).optional(),
    /** Per-project concurrency ceilings (clamped against the global caps). */
    limits: projectLimitsSchema.optional(),
    /** This project's pipeline settings, merged over the global `pipeline` (set by the dashboard). */
    pipeline: pipelineOverridesSchema.optional(),
  })
  .strict();

export const pollingSchema = z
  .object({
    interval_ms: z.number().int().positive().default(30_000),
  })
  .strict();

export const workspaceSchema = z
  .object({
    /**
     * `single_dir` (default): run the agent directly in `repo`, one task at a time, committing on the
     * repo's current branch so tasks build on each other. `worktree`: isolate each ticket in its own
     * git worktree branched off `base_branch`, merged back on accept (see `merge_on_accept`).
     */
    mode: z.enum(workspaceModes).default('single_dir'),
    /** Resolved to <os.tmpdir()>/symphony_workspaces when omitted (see resolve.ts). worktree mode only. */
    root: z.string().optional(),
    /** The project repo. `single_dir`: a LOCAL path the agent edits directly. `worktree`: the repo
     * (local path or git URL) every ticket worktrees off. */
    repo: z.string().optional(),
    branch_prefix: z.string().default('symphony/'),
    /** worktree mode: branch new worktrees off this branch (defaults to the clone's default branch). */
    base_branch: z.string().optional(),
    /** worktree mode: on accept (review→Done), merge the issue branch into `base_branch` so the next
     * worktree builds on top. Disable to keep branches isolated. */
    merge_on_accept: z.boolean().default(true),
  })
  .strict();

export const hooksSchema = z
  .object({
    after_create: z.string().optional(),
    before_run: z.string().optional(),
    after_run: z.string().optional(),
    before_remove: z.string().optional(),
    timeout_ms: z.number().int().positive().default(60_000),
  })
  .strict();

export const agentBackendKinds = ['claude-sdk', 'claude-cli', 'codex-cli', 'opencode-cli'] as const;
export const permissionModes = [
  'default',
  'acceptEdits',
  'bypassPermissions',
  'plan',
  'dontAsk',
  'auto',
] as const;
/** Claude settings layers the agent may inherit. `user` = host-global ~/.claude (non-hermetic). */
export const settingSourceKinds = ['user', 'project', 'local'] as const;
/** Per-ticket complexity ratings (profile keys). Order matters: escalation is upward-only. */
export const complexityLevels = ['simple', 'standard', 'complex'] as const;
/** Verification depth the system prompt mandates: targeted check vs full build+tests+lint+review. */
export const verificationDepths = ['light', 'full'] as const;

const effortEnum = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * One complexity profile: the agent knobs a ticket's rating selects (claude-sdk backend only).
 * Precedence per field: explicit per-ticket override (`issue.effort`/`issue.model`) > profile >
 * global `agent.*` > model/SDK default.
 */
const profileSchema = (defaults: {
  effort?: (typeof effortEnum)['options'][number];
  verification: (typeof verificationDepths)[number];
}) =>
  z
    .object({
      /** Reasoning effort for tickets at this rating; omit to inherit `agent.effort`. */
      effort:
        defaults.effort !== undefined ? effortEnum.default(defaults.effort) : effortEnum.optional(),
      /** Model for tickets at this rating; omit to inherit `agent.model`. */
      model: z.string().optional(),
      /** Verification depth rendered into the system prompt. */
      verification: z.enum(verificationDepths).default(defaults.verification),
      /** Agent step budget for this rating; omit to inherit `agent.max_agent_steps`. */
      max_agent_steps: z.number().int().positive().optional(),
    })
    .strict();

export type AgentProfile = z.infer<ReturnType<typeof profileSchema>>;

export const agentSchema = z
  .object({
    backend: z.enum(agentBackendKinds).default('claude-sdk'),
    model: z.string().optional(),
    /** APPEND text layered on the `claude_code` system-prompt preset; overrides the built-in default. */
    system_prompt: z.string().optional(),
    /** Reasoning effort (SDK `effort`). Omit to use the model default ('high'). */
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    /** Thinking mode (SDK `thinking`): `adaptive` (Claude decides depth) or `disabled`. */
    thinking: z.enum(['adaptive', 'disabled']).optional(),
    /**
     * Complexity → agent-knob routing (claude-sdk backend only; CLI backends keep the flat
     * `agent.*` resolution). A ticket's `complexity` rating (or `default_profile` when unset)
     * selects one profile: `simple` runs cheaper with a lighter verification contract; `complex`
     * runs at `xhigh` effort; `standard` inherits the global knobs with full verification —
     * so an unconfigured setup behaves exactly as before.
     */
    profiles: z
      .object({
        simple: profileSchema({ effort: 'medium', verification: 'light' }).prefault({}),
        standard: profileSchema({ verification: 'full' }).prefault({}),
        complex: profileSchema({ effort: 'xhigh', verification: 'full' }).prefault({}),
      })
      .prefault({}),
    /** Profile applied to tickets without an explicit `complexity` rating. */
    default_profile: z.enum(complexityLevels).default('standard'),
    max_budget_usd: z.number().positive().optional(),
    permission_mode: z.enum(permissionModes).default('bypassPermissions'),
    /**
     * Claude Code `sandbox` settings passed through verbatim (claude-sdk only), e.g.
     * `{ enabled: true, autoAllowBashIfSandboxed: true }`. In worktree mode commits write to the
     * shared clone, so its path must be listed under `filesystem.allowWrite`.
     */
    sandbox: z.record(z.string(), z.unknown()).optional(),
    allowed_tools: z.array(z.string()).optional(),
    disallowed_tools: z.array(z.string()).optional(),
    /**
     * Symphony's per-task RE-PROMPT budget — NOT the agent's internal step count. How many times the
     * worker (re-)prompts the agent within one dispatch. Default 2 = one full delegation (turn 1) plus
     * at most one finish-up nudge (turn 2) if the agent stops before parking the issue for review. The
     * agent's own agentic loop (planning/todos/tool calls) is uncapped within a turn — see
     * `max_agent_steps`.
     */
    max_turns: z.number().int().positive().default(2),
    /**
     * Cap on consecutive continuation re-dispatches before an issue is blocked for operator input.
     * NOTE the off-by-one: the cap is checked BEFORE re-dispatching, so `1` means ZERO continuation
     * re-dispatches — the first exhaustion blocks immediately (the single finish-up nudge already
     * lives inside the worker turn loop as turn 2). Set `2` to allow one re-dispatch, etc.;
     * 0 = unlimited. The default surfaces a still-unfinished task to a human instead of looping.
     */
    max_continuations: z.number().int().nonnegative().default(1),
    /**
     * The agent's OWN internal step budget within a single delegation (maps to the SDK's `maxTurns`):
     * model↔tool cycles, not Symphony re-prompts. Omit (default) to leave it UNCAPPED so one delegation
     * runs the task to completion; set a positive integer only to bound a runaway agent loop.
     */
    max_agent_steps: z.number().int().positive().optional(),
    max_concurrent_agents: z.number().int().positive().default(10),
    /**
     * Concurrency cap for READ-ONLY plan + order/sequence runs. These runs never write the tree
     * (permissionMode:'plan'), so they get their OWN pool separate from implementation runs: in
     * single_dir the operator can run several plans in parallel (and queue more) even though impl
     * stays 1-at-a-time; in worktree the two pools are fully independent. Default 3.
     */
    max_concurrent_plans: z.number().int().positive().default(3),
    max_concurrent_agents_by_state: z.record(z.string(), z.number().int().positive()).default({}),
    max_retry_backoff_ms: z.number().int().positive().default(300_000),
    /** Max consecutive failure retries before an issue is blocked for operator input. 0 = unlimited. */
    max_failure_retries: z.number().int().nonnegative().default(5),
    turn_timeout_ms: z.number().int().positive().default(3_600_000),
    /**
     * Orchestrator-side coarse stall backstop (above the backend idle watchdog, which fires first
     * and cleaner). Tool-aware: an entry with an in-flight tool call is never treated as stalled,
     * and the pre-first-event setup phase (worktree clone / before_run) gets 3× this allowance.
     * 0 disables stall detection.
     */
    stall_timeout_ms: z.number().int().nonnegative().default(900_000),
    /**
     * Backend idle watchdog: kill a turn whose event stream goes silent for this long (upstream
     * stall) — faster + cleaner than the hard `turn_timeout_ms`. The timer resets on EVERY event
     * and is SUSPENDED while a tool_use awaits its tool_result, so a long silent build/test run
     * doesn't trip it (`turn_timeout_ms` stays the backstop for a truly hung tool). 0 disables.
     */
    idle_timeout_ms: z.number().int().nonnegative().default(300_000),
    /** Override the agent binary. claude-sdk: which Claude Code to run (default: `claude` on PATH). */
    command: z.string().optional(),
    /**
     * Global default Claude config dir → `CLAUDE_CONFIG_DIR` for every agent run (SDK + CLI), selecting
     * which local Claude login/subscription the agent authenticates as. A project's `config_dir`
     * overrides it. Selecting an account via the config dir (not a shell alias / different binary) is
     * the supported, backend-agnostic lever.
     */
    config_dir: z.string().optional(),
    /**
     * Global default extra environment injected into the agent process (SDK subprocess + CLI child).
     * A project's `env` overrides per key. Useful for token-based auth (e.g. `CLAUDE_CODE_OAUTH_TOKEN`)
     * as a fallback when a shared macOS Keychain makes `config_dir` alone insufficient.
     */
    env: z.record(z.string(), z.string()).optional(),
    /** CLI backends: supervise the agent under a tmux session (attach + raw log file). */
    tmux: z.boolean().default(false),
    /**
     * Which Claude settings layers the agent inherits (SDK `settingSources`). Default drops the
     * host-global `user` layer so per-issue runs are reproducible; keeps the worktree's own
     * `project`/`local` `.claude` config. Set `['user','project','local']` to inherit everything.
     */
    setting_sources: z.array(z.enum(settingSourceKinds)).default(['project', 'local']),
    /** CLI backends: pass `--strict-mcp-config` so only Symphony's `--mcp-config` servers load
     * (ignores the host's global/project MCP servers, which can stall a turn). */
    strict_mcp_config: z.boolean().default(true),
    /** Persist a durable per-run `events.jsonl` under `logs_root` for every backend (post-mortem). */
    persist_run_log: z.boolean().default(true),
    /** Stream partial-message deltas (live text) where the agent supports it; off = full messages. */
    stream_partial_messages: z.boolean().default(false),
    /**
     * Poll the operator's Claude subscription usage limits (5h + weekly) for the dashboard top-bar
     * gauge. On by default for Claude backends: it reads the Claude Code OAuth token (file/Keychain)
     * and hits the UNDOCUMENTED `oauth/usage` endpoint. It only returns data on a Claude Pro/Max login
     * (API-key auth → the gauge shows "n/a") and may prompt for macOS Keychain access on first read.
     * Set `false` to disable the polling entirely (hides the gauge).
     */
    usage_limits: z.boolean().default(true),
    /** Optional env var name holding the agent API key (parse-only in v1; host login used). */
    api_key_env: z.string().optional(),
  })
  .strict();

/**
 * Plan-mode config (the read-only "Plan" run launched from a Backlog ticket). Plan runs always force
 * `permissionMode:'plan'`, default to stronger reasoning than execution, and never move the ticket's
 * state. See SPEC / CLAUDE.md "plan mode".
 */
export const planSchema = z
  .object({
    /**
     * How the planning agent surfaces a clarifying question: `live` keeps the run open and continues
     * in-session the instant the operator answers (best continuity; holds an agent slot while waiting);
     * `pause` parks the ticket as "needs input" and resumes the agent's session on answer (frees the
     * slot). Flip it from the dashboard Settings.
     */
    qa_mode: z.enum(['live', 'pause']).default('live'),
    /** Reasoning effort for plan runs (stronger default than execution). A ticket's `effort` overrides. */
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
    /** Thinking mode for plan runs (SDK `thinking`). */
    thinking: z.enum(['adaptive', 'disabled']).default('adaptive'),
    /** Optional model override for plan runs (falls back to `agent.model`; a ticket's `model` overrides). */
    model: z.string().optional(),
    /** APPEND text layered on the plan system-prompt preset; overrides the built-in plan contract. */
    system_prompt: z.string().optional(),
    /**
     * Backend idle watchdog for plan runs (ms). Auto-disabled while a question is pending (so the open
     * `live`-mode query is not killed while the operator thinks). 0 disables entirely.
     */
    idle_timeout_ms: z.number().int().nonnegative().default(300_000),
  })
  .strict();

/**
 * Sequence-mode config (the read-only "ordering" run launched from the Sequence tab over a SUBSET of
 * Backlog tickets). Mirrors {@link planSchema} — forces `permissionMode:'plan'`, defaults to stronger
 * reasoning — but operates on N tickets and produces a dependency-ordered sequence, not a per-ticket
 * plan. Feature-gated on the claude-sdk backend + a tracker order store.
 */
export const orderSchema = z
  .object({
    /** Master switch for the Sequence feature (hides the tab/endpoints when false). */
    enabled: z.boolean().default(true),
    /** How a sequencing question is surfaced — same semantics as `plan.qa_mode`. */
    qa_mode: z.enum(['live', 'pause']).default('live'),
    /** Reasoning effort for ordering runs. */
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
    /** Thinking mode for ordering runs (SDK `thinking`). */
    thinking: z.enum(['adaptive', 'disabled']).default('adaptive'),
    /** Optional model override for ordering runs (falls back to `agent.model`). */
    model: z.string().optional(),
    /** APPEND text layered on the order system-prompt preset; overrides the built-in contract. */
    system_prompt: z.string().optional(),
    /** Backend idle watchdog for ordering runs (ms); auto-disabled while a question is pending. */
    idle_timeout_ms: z.number().int().nonnegative().default(300_000),
    /** Hard cap on tickets per ordering run (bounds prompt size). */
    max_subset_size: z.number().int().positive().default(20),
  })
  .strict();

/**
 * Factory config: one specification → plan → tickets → implementation → independent verification →
 * integration → whole-spec audit. Nothing runs until an operator starts a factory run. claude-sdk only.
 */
export const factorySchema = z
  .object({
    /** Start implementing as soon as the plan is valid, without the operator's approval. */
    auto_approve: z.boolean().default(false),
    /** Move a run's tickets to Done once they pass the pipeline; false waits for a human accept. */
    auto_accept: z.boolean().default(true),
    /** Rounds of gap-closing tickets after a whole-spec audit before the operator is asked. */
    max_audit_rounds: z.number().int().nonnegative().default(2),
    max_tickets: z.number().int().positive().default(40),
    /** Largest accepted specification, in characters (it is sent to the planner whole). */
    max_spec_chars: z.number().int().positive().default(400_000),
    /** Pause the run once its tickets and its own agents together have cost this much. */
    max_total_cost_usd: z.number().positive().optional(),
  })
  .strict();

export const serverSchema = z
  .object({
    port: z.number().int().nonnegative().optional(),
    host: z.string().default('127.0.0.1'),
  })
  .strict();

/** Legacy Codex block — parsed (back-compat) but timeouts also read from `agent.*`. */
export const codexSchema = z.looseObject({
  command: z.string().optional(),
  turn_timeout_ms: z.number().int().positive().optional(),
  read_timeout_ms: z.number().int().positive().optional(),
  stall_timeout_ms: z.number().int().nonnegative().optional(),
});

/** Remote workers — parse-only in v1 (SSH deferred). */
export const workerSchema = z
  .object({
    ssh_hosts: z.array(z.string()).default([]),
    max_concurrent_agents_per_host: z.number().int().positive().optional(),
  })
  .strict();

export const configSchema = z
  .object({
    tracker: trackerSchema.prefault({}),
    /** Registry of switchable projects (dashboard project switcher). */
    projects: z.array(projectEntrySchema).default([]),
    /** Root dir for raw tmux session logs. Resolved to <tmpdir>/symphony_logs when omitted. */
    logs_root: z.string().optional(),
    /** Filename of a project's own overrides+prompt file, looked up inside its repo. */
    project_workflow_filename: z.string().default('WORKFLOW.md'),
    polling: pollingSchema.prefault({}),
    workspace: workspaceSchema.prefault({}),
    hooks: hooksSchema.prefault({}),
    agent: agentSchema.prefault({}),
    plan: planSchema.prefault({}),
    order: orderSchema.prefault({}),
    factory: factorySchema.prefault({}),
    pipeline: pipelineSchema,
    server: serverSchema.optional(),
    worker: workerSchema.optional(),
    codex: codexSchema.optional(),
  })
  .strict();

/** Parsed (pre-resolution) config — `$VAR`/`~` still literal. */
export type ParsedConfig = z.infer<typeof configSchema>;
export type TrackerConfig = z.infer<typeof trackerSchema>;
export type ProjectEntry = z.infer<typeof projectEntrySchema>;
export type ProjectLimits = z.infer<typeof projectLimitsSchema>;
export type DevServerConfig = z.infer<typeof devServerSchema>;
export type AgentConfig = z.infer<typeof agentSchema>;
export type PlanConfig = z.infer<typeof planSchema>;
export type OrderConfig = z.infer<typeof orderSchema>;
export type FactoryConfig = z.infer<typeof factorySchema>;
export type PipelineConfig = z.infer<typeof pipelineSchema>;
export type PipelineOverrides = z.infer<typeof pipelineOverridesSchema>;
export type WorkspaceConfig = z.infer<typeof workspaceSchema>;
export type HooksConfig = z.infer<typeof hooksSchema>;
export type ServerConfig = z.infer<typeof serverSchema>;
