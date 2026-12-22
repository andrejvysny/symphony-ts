# CLAUDE.md — symphony-ts

Guidance for working in this TypeScript reimplementation of Symphony. See `../SPEC.md` for the
authoritative behavioral contract and `../CLAUDE.md` for the repo overview.

## What this is

An agent-agnostic orchestrator: polls a **local file-based task store** (`~/.symphony`, plain JSON —
no Docker, no database, no external services, no auth), gives each ticket an isolated **git
worktree**, and runs a **local coding agent** (Claude Code by default) until the ticket reaches a
terminal state. A single-user local app for delegating tasks to coding agents. v1 ships two backends
behind one `CodingAgentBackend` interface — Claude Agent SDK and a CLI stream-json family
(claude/codex/opencode).

## Commands (run from this directory)

- `pnpm install` — deps (Node ≥ 22, pnpm@10)
- `pnpm build` — tsup, all packages (build deps before typechecking a dependent package; the
  dashboard build is `tsup && vite build`, so its Preact client is bundled by `pnpm build` too)
- `pnpm test` — vitest, all packages
- Gates (CI runs them in this order): `pnpm build && pnpm test && pnpm typecheck && pnpm lint && pnpm format:check`.
  `pnpm format` writes; `pnpm format:check` is the gate.
- Single test file: `pnpm --filter @symphony/core exec vitest run src/orchestrator/orchestrator.test.ts`
- Run it: `symphony --port 4500` (bare, from anywhere) — global multi-project mode: reads/writes
  `~/.symphony/WORKFLOW.md` (the project registry + every global default) and hosts every `open: true`
  project in one process. A repo's own `<repo>/WORKFLOW.md` is an OPTIONAL per-project overrides+prompt
  layer merged over the global one (denylist below). `--workflow <p>` loads exactly that one file
  instead (old single-project mode; `node apps/cli/dist/main.js ./WORKFLOW.md --port 4500` is this form
  via a positional path, which one-time-migrates a legacy `projects:`/`tracker.project_id` file into
  the global registry). `symphony ticket create "<title>" [--project <id>] [--desc --state --priority]`.
  No services to start — state lives in `~/.symphony`.
- `pnpm dev` — watch mode. Two URLs: **:4500** = orchestrator API + the built Preact SPA (production-style, no client HMR); **:5173** = Vite HMR dev server for frontend work (proxies `/api`, incl. SSE, to :4500). Open :5173 while editing `apps/dashboard/client`. (The dashboard's `dev` is `tsup --watch` with `clean:false` so it doesn't wipe the vite-built `dist/client`; `build` does an explicit `pnpm clean` first.)

## Architecture (the load-bearing parts)

- `packages/core/src/orchestrator/orchestrator.ts` — the heart. A long-lived class with a **serial
  mutation queue (concurrency 1)** that replaces Elixir's GenServer mailbox: every state write goes
  through `enqueue()`. Holds running/claimed/blocked/retry maps + token totals. Owns poll tick,
  dispatch, retry/backoff, reconcile (stall + tracker-state + blocked), startup cleanup, snapshot.
- `orchestrator/worker.ts` — runs one issue: worktree → before_run → turn loop (≤ max_turns,
  continuation on same session) → after_run. Returns completed/blocked/failed/aborted.
- `packages/core/src/host/` — supervises N concurrently-running projects in ONE process, sharing one
  `SlotPool` budget (`slot-pool.ts`; see Invariants); `Orchestrator` itself stays single-project.
  `ProjectHost` owns the registry + open/close/reopen lifecycle (`persistGlobal` serializes every write
  to the global `~/.symphony/WORKFLOW.md`). `ProjectRuntime` (`project-runtime.ts`) is everything ONE
  open project owns — its `Orchestrator`, tracker, workspace manager, bridge socket, dev server — built
  by `ProjectHost.open()` and released by `close()`. `project-config.ts` composes a project's live
  config (global ← the project's own `<repo>/WORKFLOW.md` ← its registry entry), stripping
  `PROJECT_LAYER_DENYLIST` (`projects`, `tracker.data_root`, `tracker.project_id`, `polling`,
  `agent.max_concurrent_agents`/`max_concurrent_plans`, `project_workflow_filename` — host-owned; a
  per-project layer can't set them, and doing so logs a warning). `migrate-legacy-workflow.ts` /
  `migrate-open-state.ts` (`config/`) are the one-time migrations `ProjectHost.start()` runs first (old
  single-project `./WORKFLOW.md` → hoisted into the global registry; `tracker.project_id` →
  `projects[].open: true`).
- `packages/agent-backends` — the agent-agnostic seam. `backend.ts` defines `CodingAgentBackend` +
  the normalized `AgentEvent` vocabulary. `claude-sdk/` wraps the SDK; `cli-stream-json/` is the
  declarative-adapter + one-engine pattern (`agent-defs.ts` = config per agent, `engine.ts` spawns +
  parses, `parsers/` normalize each agent's JSONL). With `agent.tmux`, `engine.ts` instead runs the
  CLI agent under a tmux session (`tmux.ts` = injectable `TmuxController`), `tee`s raw stdout to a
  `run.jsonl` log it tails, and emits a `process_started` event (pid + session name). tmux ownership
  lives entirely here — the orchestrator only records the session name and aborts (abort → kill).
- `packages/tracker` — `Tracker` interface, `FileTracker` (the default; per-issue JSON store under
  `<data_root>/projects/<projectKey>/`, in `file/{store,adapter}.ts`), `MemoryTracker` (tests), and
  the agent-facing semantic tracker tools `tracker_get_task`/`tracker_update_status`/
  `tracker_add_comment` (`tools/file-semantic.ts`, shared by the SDK MCP server + the stdio bridge
  client). `file/store.ts` does atomic temp+rename writes and a **process-wide per-file async mutex**
  (keyed by absolute path) so the orchestrator's tracker and the SDK MCP executors' tracker serialize.
  `meta.json` is the single source of truth for issue ids (`<IDENTIFIER>-<seq>`).
- **Plan mode** (read-only "Plan" track on Backlog tickets, claude-sdk only): a parallel,
  manually-triggered run that produces a reviewable markdown plan and never moves the ticket's state.
  `agent-backends/src/mcp/sdk-plan-tools.ts` = the in-process `symphony_ask`/`symphony_submit_plan`
  tools; `orchestrator/plan-worker.ts` = the single `permissionMode:'plan'` run (no turn loop, no
  integrate, cleanup-only); the orchestrator owns the `planRuns`/`pendingAsks` maps + `startPlan`/
  `answerPlanQuestion`/`revisePlan`/`editPlan`/`add|resolvePlanComment`/`approvePlan`/`cancelPlan`
  (the tool executors are closures over the run; `plan.qa_mode` live=block-in-session vs pause=park+
  resume). The plan persists on the issue's optional `plan` field (`PlanStore` tracker capability,
  text-quote-anchored comments). Approve moves Backlog→entry-lane and `builder.build()` injects the
  approved plan into the implementation prompt. UI: `apps/dashboard/client/src/plan.tsx`.
- **Pipeline** (`packages/core/src/pipeline/`, claude-sdk only): judges every ticket whose implementer
  moved it to `review_state`: `check` (mergeable + `pipeline.check_command`), then all enabled
  reviewers in parallel, then accept, rework or hold; after the merge the optional release steps
  (`post_check`, `merge_review`, `deploy`, `smoke`, `rollback`, `incident`, `release_notes`).
  `PipelineController.tick()` runs inside the poll cycle, before the factory's. State is the issue's
  `pipeline` field (`IssuePipeline`, `@symphony/shared`). `agents.ts` = the roster (built-ins + the
  operator's own), `stages.ts` = sessions on the plan slot pool (keys `review:<agent>:<issue>`,
  `check:<issue>`, `release:<issue>`), `command.ts` runs operator commands, `previews.ts` runs a
  ticket's application. Prompts: `prompt/pipeline-prompt.ts`. API: `GET|PATCH /projects/:id/pipeline`,
  `POST|DELETE …/issues/:id/preview`. The PATCH writes `projects[].pipeline` in the global file.
- **Factory** (`packages/core/src/factory/`, claude-sdk only): one specification → plan → tickets →
  pipeline → audit. `FactoryController` is a durable state machine (`FactoryRun`, stored by the
  `FactoryStore` tracker capability at `<projectDir>/factory/<runId>/`); its `tick()` runs inside the
  orchestrator's poll cycle and all writes go through `enqueue()`. Its tickets are ordinary ones; only
  the planner and the auditor are its own stages, reporting through
  `agent-backends/src/mcp/sdk-factory-tools.ts`. Surfaces: `apps/cli/src/factory.ts`,
  `routes/factory.ts`, `client/src/factory.tsx`.
- `packages/core/src/workspace` — git worktrees off one shared clone, hooks, path-safety invariants.
- `packages/core/src/config` + `workflow` — zod schema, `$VAR`/`~` resolution, WorkflowStore hot-reload
  (1s stat-poll, last-known-good on bad reload).
- `packages/core/src/prompt` — `system-prompt.ts` (the Claude-optimized operating contract appended to
  the `claude_code` preset on every turn; override via `agent.system_prompt`) + `builder.ts` (renders
  the per-issue `WORKFLOW.md` body via Liquid, plus continuation guidance). `agent.effort`/
  `agent.thinking` tune reasoning depth.
- `apps/dashboard` — fastify JSON API (`src/server.ts`, routes split under `src/routes/`) + a
  **Preact + Vite SPA** (`client/`: `pipeline` (live diagram; `pipeline-model.ts` decides where a
  ticket is), kanban `board`, `agent-drawer` + `agent-log`, `ticket-progress`, `projects` switcher, `settings`, `agents`,
  `modals`) served from `dist`. Every per-project route is scoped under `/api/v1/projects/:projectId/…`
  (state, meta, capabilities, board, issues, plan, orders, sessions, dev-server); host-level routes
  (`/api/v1/system`, `/capabilities`, `/activity`, `/settings`, `/usage-limits`, `/events`, the
  `projects` registry CRUD + `projects/:id/open|close`, `sessions/terminate-all`) are unscoped.
  `/api/v1/events` is SSE v2: a `hello` event carries `server_id`/`api_version`/`seq`/`activity` for a
  fresh client to paint from, then every event carries a monotonic `seq` from one shared `EventHub`
  (per-project board changes debounced 200ms). There is no "active" project any more — the board
  **opens/closes/view-switches** between projects instead of re-pointing a single orchestrator:
  `apps/cli` builds one `DashboardHost` over a `ProjectHost`
  (`packages/core/src/dashboard/{types,project-source,host,host-projects}.ts`, which replaced the old
  single-project `dashboard-source.ts`), and the client's `setSelectedId` is a pure view switch (cached
  paint + background revalidate) — no server call.
- `packages/core/src/tracker-bridge.ts` — a loopback **Unix-socket bridge**, one PER OPEN PROJECT
  (`<data_root>/sockets/<sanitized-project-key>.sock`, built by `ProjectHost.open()`). Out-of-process
  CLI agents (claude-cli/codex/opencode) drive that project's tracker through it so the process stays
  the **single writer** of the file store (no cross-process locking) even with N projects open at
  once. The in-process SDK backend skips the bridge and calls the executors directly.
- `packages/core/src/observability` — `createLogger` (pino; pretty by default, `--json-logs` for JSON).

## Conventions

- TS strict (`exactOptionalPropertyTypes` — never assign `undefined` to optional props; spread them
  conditionally: `...(x !== undefined ? { x } : {})`). Also `noUncheckedIndexedAccess` (array/record
  index access is `T | undefined` — guard or `!` it) and `verbatimModuleSyntax` (use `import type`).
  ESM `NodeNext` — relative imports end in `.js`.
- Internal imports use package names (`@symphony/core`). No `tsc -b`/project references — each package
  builds independently with tsup (emits its own d.ts). After editing a package others depend on,
  rebuild it before typechecking the dependents.
- Keep the orchestrator **agent-neutral**: anything agent-specific lives only in `agent-backends`.
- zod v4: use `.prefault({})` (not `.default({})`) for nested-object defaults.
- Tests use `MemoryTracker` + `MockBackend`/`GatedBackend` + `FakeWorkspaceManager` (in `core/src/test-support.ts`)
  with `vi.useFakeTimers()`. Real git-worktree + CLI-engine paths have dedicated subprocess tests.

## Invariants (do not break)

- **Workspace mode** (`workspace.mode`, default `single_dir`): `single_dir` runs the agent directly in
  `workspace.repo` (a local path) on its current branch, ONE task at a time (the orchestrator clamps
  `availableSlots` to 1), so tasks build on each other; `cleanup`/`integrate` are no-ops and there are no
  worktrees. `worktree` keeps the shared-clone + per-issue-worktree model. The factory
  (`runtime.buildWorkspaceManager`) picks the manager; `SingleDirWorkspaceManager` vs `WorkspaceManager`
  both implement `IWorkspaceManager` (+ `integrate`).
- Agent cwd must equal the workspace path; in `worktree` mode it must stay under `workspace.root`
  (path-safety). In `single_dir` mode the workspace IS the repo toplevel (intended; `assertUnderRoot`
  is not applied there).
- The orchestrator is **mostly** read-only on the tracker — the agent moves tickets via the semantic
  tracker tools and may only set active + `review_state`, never a terminal state. The orchestrator
  itself writes the tracker in six narrow spots (plus the pipeline and the factory, below): `markInProgressOnPickup` (entry-lane → In Progress on
  dispatch, awaited), `finalizeTerminal` (worktree-mode merge-on-accept comment),
  `migrateDroppedStates` (one-time Rework/Merging → In Progress), `persistUsage` (cumulative
  per-task token/cost usage written onto the issue's `usage` field on every worker exit — best-effort),
  `commitOrder` (the Sequence-approve path: writes `rank` + `blockedBy` then moves the batch Backlog →
  entry lane), and `approvePlan`'s `setComplexityIfUnset` (applies the planning agent's suggested
  complexity only when the operator set none). CLI-backend writes funnel through the orchestrator's bridge.
- **Complexity profiles** (claude-sdk only): a ticket's optional `complexity`
  (`simple|standard|complex`) selects `agent.profiles.<rating>` (effort/model/verification/
  max_agent_steps), resolved per turn in `worker.ts`. Precedence per knob: `issue.effort|model` >
  profile > global `agent.*` > model default; profile selection `issue.complexity >
agent.default_profile`. The system prompt has exactly TWO variant texts — `light` (simple; narrow
  targeted verification + a `tracker_escalate` clause) and `full` (standard/complex; build+tests+lint
  - coverage-first diff self-review + claims-vs-tool-results audit); complex differs from standard by
    effort only. `tracker_escalate` is upward-only against the EFFECTIVE rating (`complexity ??
default_profile` — the floor, threaded into the executor) via the atomic
    `escalateComplexity`/`setComplexityIfUnset` tracker ops (one locked mutateIssue each); its tool
    RESULT carries the full protocol text because the system prompt is fixed for the current query —
    the worker re-reads the issue (`fetchIssueById`) at each turn ≥2 so the next query runs at the
    raised profile. The protocol text lives ONLY in the system prompt; the WORKFLOW body is task data.
    `agent.system_prompt` override disables the profile-scaled text (effort/model routing still
    applies). Routing is gated to `backend === 'claude-sdk'`: claude-cli consumes systemPrompt/maxTurns
    and codex/opencode consume model from RunOptions (codex/opencode silently drop systemPrompt+effort,
    claude-cli drops effort), and the CLI stdio bridge exposes exactly the three base tracker tools —
    no escalation wording may reach a backend without the tool. Tracker tool descriptions are
    single-sourced in `@symphony/shared` (`tracker-tool-descriptions.ts`); tracker re-exports them.
    Plan mode suggests a rating via `symphony_submit_plan`'s optional `complexity` field
    (`plan.suggestedComplexity`, replaced per agent submission), applied on approval only when unset.
    Each worker turn appends a structured `dispatch` record (profile/effort/prompt variant) to the
    per-turn audit log.
- The file store keeps state id === state name. `blockedBy` is `[]` for every non-sequenced ticket; the
  **Sequence** feature (`approveOrder` → `commitOrder`) is the only thing that populates it, which
  activates the `blockedByNonTerminal` dispatch gate (`dispatch.ts`). `fetchCandidateIssues` refreshes
  each blocker's `state` from the live issue set (`refreshBlockerStates`) and drops deleted blockers, so
  the gate is never stale and a dangling blocker can't deadlock. The orchestrator's active/terminal
  classification comes from `config.tracker.{active,terminal}_states` (state **names**); `states.json`
  is display-only (lane order + type/color) and tolerates drift (an issue in a state missing from it
  still gets a board lane).
- **Sequence mode** (the "Sequence" tab, claude-sdk only): a parallel, manually-triggered, read-only
  run that orders a SUBSET of Backlog tickets by dependency. Mirrors Plan mode — `orchestrator`'s
  `startOrder`/`dispatchOrder`/`onOrderSubmit`/`approveOrder`/`cancelOrder`/`reRunOrder` own the
  `state.orderRuns` map (keyed by `runId`, shares `availableSlots`); `order-worker.ts` is the single
  `permissionMode:'plan'` run; `agent-backends/src/mcp/sdk-order-tools.ts` = `symphony_ask` (reused) +
  `symphony_submit_order`; the proposal persists as a batch `OrderRun` artifact (`OrderStore`,
  `<projectDir>/orders/<runId>.json`). Dispatch order = `rank` primary in `sortForDispatch`. UI:
  `apps/dashboard/client/src/sequence.tsx`.
- Token accounting uses absolute totals only (delta = max(0, next − lastReported)), with the
  baseline reset at each turn boundary (`resetTurnBaseline` on the `result` event) because each
  backend run() reports PER-QUERY absolutes, not thread-cumulative ones. Prompt-cache tokens
  (`cacheReadTokens`/`cacheCreationTokens`) are tracked as separate fields — never folded into
  input/total — through usage events, `TokenState`, `Totals`, and the persisted `IssueUsage`.
- Worktree-mode workspaces/branches are preserved after success; on a terminal transition the
  orchestrator runs `finalizeTerminal` — for a **completed** terminal (Done/Closed) it merges the issue
  branch into `base_branch` (when `merge_on_accept`) so the next worktree builds on top, then cleans up;
  a **cancel** terminal (Cancelled/Duplicate) cleans up without merging; a merge **conflict** preserves
  the branch and surfaces a `merge_failures` banner. The Accept path for a parked-review ticket triggers
  this via `Orchestrator.onExternalMove` (the reconcile loops only see tracked issues). `single_dir`
  cleanup is a no-op (never delete the project dir).
- **One delegation per task is the default.** `agent.max_turns` (default 2) is Symphony's per-task
  RE-PROMPT budget — turn 1 is the full delegation; turn 2 (only if the agent stops while the issue is
  still active) is a single finish-up nudge via `PromptBuilder.continuation`. The agent's OWN agentic
  loop (planning/tool calls) is uncapped per turn unless `agent.max_agent_steps` is set
  (maps to the SDK's `maxTurns`; `runOpts.maxTurns` is otherwise never set). Continuation re-dispatch is
  bounded by `agent.max_continuations` (default 1, `0` = unlimited): on exhaustion the issue is moved to
  `blocked` for operator input instead of looping — so a stuck task surfaces after ≤2 runs, not ~1000.
  The turn-loop + continuation machinery is kept intact and configurable (raise the caps) for staged
  execution (blockers/ordering), now live via the Sequence feature (`blockedBy` + `blockedByNonTerminal`).
- **Claude path = the in-process SDK backend** (`claude-sdk`, the default): one `query()` runs the full
  agentic loop, tracker tools run in-process (no bridge), with clean `resume`/`canUseTool`/`maxBudgetUsd`.
  The `cli-stream-json` adapter is for non-Claude agents (codex/opencode), which drive the tracker over
  the Unix-socket bridge.
- **`ProjectHost` owns the lifecycle** — there is no more `switchProject`/single-active-project
  re-pointing. `open(id)`/`close(id)`/`reopen(id)` build/tear down a whole `ProjectRuntime` (idempotent;
  concurrent `open`s share one in-flight promise). `close` defaults to `graceful` (drain, wait ≤30s for
  in-flight runs, then release); a timeout or `mode: 'abort'` stops immediately and writes each running
  task's warm-resume checkpoint (`issue.resume`) via `orchestrator.stop({ checkpoint: true })`. `reopen`
  = abort-close + open. `Orchestrator`'s `tracker`/`workspaceManager` are now `readonly`, set once by
  `ProjectRuntime`; a live config change reaches an open project only via its `reload()` hook
  (`ProjectComposer.reload`, driven by `ProjectHost.refreshAll`), which recomposes config/prompt but
  never swaps the tracker or workspace manager instance. `acquireInstanceLock` is per `data_root`, not
  per project — one process still holds exactly one, now guarding every project sharing that store.
- Concurrency is ONE process-global `SlotPool` (`agent.max_concurrent_agents`/`max_concurrent_plans`)
  shared by every open project's impl/plan runs, optionally clamped down — never up — per project via
  `projects[].limits`; `single_dir` still structurally clamps a project's own `availableSlots` to 1 on
  top of that. Each open project gets its own `<root>/<sanitizeProjectKey(project_id)>` worktree/log/
  tmux subtree and its own bridge socket (`<data_root>/sockets/<key>.sock`) — a registry entry's
  `workspace_root`/`logs_root` are migration pins that opt OUT of this namespacing (pre-multi-project
  layouts), not something a fresh project needs to set.

## Pipeline and factory invariants

- The implementer never judges its own work. A ticket is judged on its branch brought up to date with
  base; if base moved meanwhile, it is checked again before the merge.
- A verdict counts only for the round it was made in. Any new work starts a round in which every
  enabled reviewer looks again. Switching a reviewer off releases the tickets that wait for it.
- Board tickets are merged by the operator's accept unless `pipeline.auto_accept`; a deploy happens
  only with a `deploy_command`. The incident agent files Backlog tickets and never assigns them.
- A judge's workspace is restored afterwards: reviewers and auditors cannot change what is merged.
- The factory creates tickets and cancels them with the run; the pipeline moves passed ones to Done.
  Agents still never set a terminal state.
- `mayDispatch` gates dispatch of a run's tickets (paused, materializing, cancelled). A blocker counts
  as done only once it is merged (`mergeFailures`).
- Git: always `openGit()` in `git-worktree.ts`. Plain simple-git RESOLVES on a conflicted merge, which
  used to report conflicts as merged and delete the worktree.
- Delivery only creates or moves the run's own branch in the user's repo; it never touches the checkout
  or pushes to a remote.
- A Claude usage limit is not a failure: it sets `usage_limited_until` and dispatch waits.

## Docs & references

- `../SPEC.md` — authoritative behavioral contract; `WORKFLOW.md.example` — annotated config contract.
- `docs/RUNBOOK.md` — operate/troubleshoot a live run; `docs/VALIDATION_PLAN.md` — manual validation.

## Failure-recovery layer (the load-bearing recent additions)

- **Failure classification** lives in `agent-backends/src/failure-classification.ts` (`classify()`):
  one cascade — structured category > OS signal/exit > error-text — mapping every failure onto an
  `ErrorCategory` + a derived `retryable` bit. Both backends call it; never re-derive categories ad-hoc.
- **Retry is category-aware and capped** (`orchestrator.failOrBlock`): a non-retryable failure
  (`agent_not_found`, `invalid_workspace_cwd`, `auth_required`, `prompt_too_large`, process crash) →
  `blocked` immediately; a retryable one → jittered backoff (`dispatch.retryDelay`, equal-jitter) up to
  `agent.max_failure_retries` (default 5; `0` = unlimited), then `blocked`. Never retry a hard budget stop.
- **Idle watchdog** (`agent.idle_timeout_ms`, default 300s, `0` disables) lives **inside** the backends
  (`engine.ts` + `claude-sdk-backend.ts`): resets on every event, kills a silent turn → `idle_timeout`
  (retryable). It is **tool-aware**: SUSPENDED while a `tool_use` awaits its `tool_result` (a long
  silent build/test run is not idle; `turn_timeout_ms` stays the backstop for a truly hung tool).
  The coarse orchestrator `stall_timeout_ms` (default 900s) is likewise tool-aware (skips entries
  with in-flight tools, via `RunningEntry.pendingTools`) and gives the pre-first-event setup phase
  (worktree clone / before_run) a 3× allowance.
- **Resume-on-failure** (`state.resumeSessions`): a retryable failure (or a continuation) carries the
  agent's `sessionId` to the next dispatch **only if a side-effect occurred** (a `tool_use`/`tool_result`
  was seen) — else cold restart. Cleared on terminal/nonactive/fresh-poll dispatch. A **blocked** exit
  persists a warm-resume checkpoint (`issue.resume`) instead, so an operator release re-dispatch
  resumes the session. Any turn-1 dispatch with a resume session sends the short `continuation()`
  re-orient prompt (which tells the agent to re-read the ticket comments), NOT the full delegation —
  the session already carries the task.
- **Blocked signal**: the system prompt sanctions `AskUserQuestion` as THE way an agent declares a
  blocker (after posting a comment + committing WIP). The SDK backend intercepts it via a
  `PreToolUse` hook (fires under every permission mode) + `canUseTool`, and the claude-cli parser
  maps the tool_use to `input_required` — all capture the QUESTION TEXT as the blocked reason shown
  to the operator. `allowDangerouslySkipPermissions: true` is set whenever the permission mode is
  `bypassPermissions` (SDK requirement).
- **Detection** runs once at `Orchestrator.start()` (`agent-backends` `detectAgent`): PATH + version +
  `--help` capability probe (cached). A missing binary fails `dispatchPreflight` (skip-with-reason, not
  an opaque exit-127). Capability flags gate optional CLI args (e.g. `--include-partial-messages`).
- **Hermeticity is configurable** (`agent.setting_sources` default `['project','local']`,
  `agent.strict_mcp_config` default true): the SDK drops host-global `user` settings by default and the
  CLI passes `--strict-mcp-config`, so per-issue runs are reproducible and don't inherit MCP servers that
  can stall a turn. The tracker tools are always passed explicitly, so this is safe.
- **Durable audit log** (`agent.persist_run_log`, default true): the worker appends every `AgentEvent`
  to `logs_root/<identifier>/<turn>/events.jsonl` (secrets redacted) for all backends — tests set it
  `false` to avoid file I/O. The CLI engine also folds non-JSON stdout lines into failure diagnostics
  instead of dropping them, and enforces `max_budget_usd` (parity with the SDK).
