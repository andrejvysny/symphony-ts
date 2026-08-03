# TODO — Multi-project multitasking (ProjectHost + shared SlotPool)

Plan: `~/.claude/plans/act-as-senior-software-joyful-hamming.md`
Locked: full-parallel shared pool · ProjectHost supervisor (Orchestrator stays single-project) · global config `~/.symphony/WORKFLOW.md` + per-repo overrides · legacy mode dropped w/ one-time migration · clean API break · switch = client-side view · restart restores open set · graceful close default (30s → abort+checkpoint).

- [x] M0 SlotPool — 16 tests green; reviewed (sync tryAcquire, starving-floor fairness, rotated notify, idempotent release)
- [x] M1 Orchestrator on injected SlotBudget — leases + releaseRun\*/abandon paths + capacity split + demand signal; concurrency.test.ts UNMODIFIED green; 5 new wiring tests; also fixed pre-existing leak (throw in dispatch stranded running entry). CAUTION noted in code: plan/order paths sensitive to await-frame count.
- [x] M2 Config layering — schema (+open/workflow/workspace_root/logs_root/workspace_mode/limits + project_workflow_filename), host/{project-config,project-paths}, config/migrate-open-state; 37 tests; full gates green. Note for M4: guard sanitizeProjectKey collisions between open projects (distinct ids → same key → same socket/root).
- [x] M3 Bridge per-project socket + tmux namespacing — buildMcpConfig `opts.trackerSocketPath` (legacy default preserved), tmux-name.ts (`.`-bug fixed), two-bridge isolation test; gates green, zero existing expectations changed
- [x] M4 ProjectRuntime + ProjectHost — open/close/reopen + guards (not_registered/repo_conflict/key_conflict), persist-first close, stop() preserves open flags (auto-reopen), abort-with-checkpoint, onFatal isolation, persistGlobal mutex, leak canary; 11 host tests; 469 total green. CAUTION: socket sweep unlinks `<data_root>/sockets/*` — CLI wiring must pin data_root in any test/fixture.
- [x] M5a Core dashboard contract — `dashboard/{types,shared,usage-limits,project-source,host-projects,host,index}.ts`; `ProjectSource` (per-runtime lift) + `DashboardHost` (registry CRUD via `persistGlobal`, open/close w/ code mapping, activity over `slotStats`, per-account usage cache, 200ms per-project board debounce, host-level dev-server start/stop → `dev_server_changed`); old `dashboard-source.ts` exports byte-identical (helpers moved to `dashboard/shared.ts` + imported back); +2 accessors `Orchestrator.planRunCount/orderRunCount`, `ProjectHostError` code `project_open`; 23 new tests, 319 core tests green, all gates green
- [x] M5b Server flip + CLI wiring — `createDashboardServer(DashboardHost)`; split into `lib/{sse,validate,project-scope}` + `routes/{system,projects,project-core,issues,plan,orders,legacy}` (server.ts 878→86 lines); scoped `/api/v1/projects/:projectId/*` (409 `project_not_open` / 404 `project_not_found` via `withProject`), NEW `/api/v1/system|activity` + `projects/:id/open|close` + `issues/by-identifier/:identifier`, per-project refresh limiter; DELETED `projects/switch`, `projects/close`, `GET /api/v1/:identifier`; SSE v2 (`hello` + process `server_id` + monotonic `seq` via one shared EventHub); `routes/legacy.ts` = 308+`Deprecation` shim to the single open project (409 `ambiguous_project` otherwise); CLI `runOrchestrator` → `ProjectHost` + `buildDashboardHost` (dropped hand-built tracker/backend/workspace/mcp/bridge/devServer), 2-stage SIGINT (graceful → abort+130); `test-support.ts` fakeHost/fakeProjectSource, 40 dashboard tests (was 33) incl. real-socket SSE; ZERO core changes; all gates green + live smoke run
- [x] M6 Client — `api.ts` split (`api-types.ts` DTOs + `hostApi`/`projectApi(id)` + `ApiError{status,code}`), `api-context.tsx` (`useProjectApi`, nullable provider), `use-dashboard.ts` (LRU-4 view cache, one EventSource w/ `hello`+server_id resync, 150ms per-project board debounce, 3s-unhealthy / 30s-healthy poll that skips closed views, open/close actions); switching = `setSelectedId` + cached paint + background revalidate (NO server call — `switchProject`/`closeProject()` gone); `activity-badge.tsx` (▶N ▲M + popover), `project-panels.tsx` (picker grid + "not running" panel + `sortProjects`), `manage-projects.tsx` split out of `projects.tsx` (Select/Open/Close, Remove disabled while open), CreateProject "Open after creating"; scoped components (modals/plan/sequence/agents/devserver) now take `api` from context w/ `api.projectId` in every stream/fetch effect dep; host-wide capacity gauge from `activity.global`; 4 client smoke tests (happy-dom + @testing-library/preact, `client/src/test-support.ts`, new `vitest.config.ts`); fixed pre-existing client type errors (`PlanStatus`/`OrderStatus` missing `queued`, missing `PlanQuestionOption` import). All gates green + live 2-project smoke (screenshots).
- [x] M7 Startup UX + legacy migration + retire dead machinery — `apps/cli/src/startup.ts` (`globalWorkflowPath`/`resolveWorkflowSource` explicit>legacy>global, `gitToplevel`, `findProjectForCwd`, `resolveTicketProject`); `config/migrate-legacy-workflow.ts` (one-time hoist of a cwd `./WORKFLOW.md` into `~/.symphony/WORKFLOW.md` — absolutizes paths, appends only MISSING `projects[]`, copies `tracker.project_id` only when global has none, pins `entry.workflow` when `<repo>/<filename>` would miss it, atomic temp+rename w/ validate-before-write, legacy file never touched, idempotent; composes with `migrateOpenState`); cwd auto-open rule after `host.start()`; `ticket create --project <id>` (flag > cwd/git-toplevel > sole project > error listing ids) w/ stdout kept clean via a stderr logger. DELETED `dashboard-source.{ts,test.ts}` (DTOs inverted INTO `dashboard/types.ts`), `orchestrator-switch.test.ts`, `Orchestrator.switchProject`/`applySettings`/`applyConfig` + `trackerFactory`/`workspaceManagerFactory` deps (tracker + workspaceManager now `readonly`); `mcpConfigFactory` KEPT (ProjectRuntime reload path). 40 new tests (19 core migrate-legacy + 21 cli startup); 327 core / 31 cli; all gates green + live 2-project smoke (hoist → auto-open → board).
- [x] M8 Cleanup — DELETED `apps/dashboard/src/routes/legacy.ts` + registration + its 4 server.test.ts cases (308 shim, ambiguous_project); dashboard `typecheck` script now `tsc --noEmit && tsc -p client --noEmit` (client typechecked clean, no errors surfaced) + root `typecheck` → `pnpm -r typecheck` (added a `typecheck` script to every package, mirroring the old bare `exec tsc --noEmit`); `host-projects.ts` `createProject` slug-derives an issue-id prefix from the name when `identifier` is blank (multi-word → initials acronym ≤6, single word → first ≤4 alnum chars, `[A-Z][A-Z0-9]{1,5}` else `SYM`; dashboard route relaxed to not require `identifier`) + 1 new host.test.ts case (multi/single/fallback); removed the inert `--logs-root` CLI flag (main.ts) + help text, noting `logs_root:` as the replacement; CLAUDE.md/RUNBOOK.md/README.md/WORKFLOW.md.example rewritten for the host layer (ProjectHost open/close/reopen semantics, scoped `/api/v1/projects/:id/…` + SSE v2, per-project socket/log/tmux namespacing, shared SlotPool + structural clamps, migration pins, readonly orchestrator tracker/workspaceManager — `switchProject` is gone); usage gauge shows an account label when open projects span >1 CLAUDE_CONFIG_DIR. 529 tests (532 − 4 removed + 1 new); all gates green (build/test/typecheck incl. client/lint/format).

- [x] Post-M8 — `workflow-template.ts` (`symphony init`) rewritten as a per-project layer (no host-owned keys; the legacy scaffold would boot zero projects) + test tightened. Final end-to-end smoke: bare start w/ temp HOME → 2 projects created+opened via API (slug identifier derived) → `open_projects: 2` → SIGINT + restart → both auto-reopened.

DONE — all 9 milestones + cleanup. 529 tests, all gates green. NOT committed (per rules).
Follow-ups (operator): live validation with a real Claude agent on 2 concurrent projects (plan Verification §7 — codex CLI backend per-project socket writes); consider `symphony tidy` to move pinned legacy worktree/log layouts into namespaced paths later.

Rules: no commits unless told. Gate per milestone: `pnpm build && pnpm test && pnpm typecheck && pnpm lint && pnpm format:check`.

---

# TODO — Complexity profiles + prompt rewrite (token-efficiency routing)

Plan: `~/.claude/plans/act-as-expert-on-sequential-lantern.md`
Locked: hybrid escalation (tool + prompt) · claude-sdk-gated routing · 2 prompt variants (light/full) · plan-mode suggests complexity.

- [x] P1 shared — `IssueComplexity`, `NormalizedIssue.complexity`, `COMPLEXITY_ORDER`, `tracker-tool-descriptions.ts` (4 tools + escalate protocol text)
- [x] P2 tracker — input/patch/store/adapter/memory/null + cache-field fix + `fetchIssueById` (on Tracker) + `ComplexityWriter` (`escalateComplexity`/`setComplexityIfUnset`, atomic via mutateIssue) + `tracker_escalate` executor (floor in opts) + description re-exports
- [x] P3 agent-backends — sdk-tracker-tool.ts shared descriptions + `tracker_escalate` registered only when deps carry the executor (SDK impl runs)
- [x] P4 core config — `agent.profiles` (simple=medium/light, standard=inherit/full, complex=xhigh/full) + `default_profile` (prefault)
- [x] P5 core prompt — rewrite: 2 variants (full 3,998 chars / light 4,107 vs old ~4,300), new `<narration>`, act-don't-overplan, autonomy clause, coverage-first review, claims audit; builder render-default + slim DEFAULT_PROMPT (id fix) + continuation audit line; system-prompt.test.ts (6) + builder tests
- [x] P6 core worker — claude-sdk-gated resolution block + per-turn `fetchIssueById` re-read + dispatch record line in audit log; runtime.ts threads escalation floor; 8 new worker tests incl. mid-run escalation
- [x] P7 plan-mode — `suggestedComplexity`: submit schema field, plan-prompt clause, onPlanSubmit persist (replaced per submission), approvePlan `setComplexityIfUnset`; 2 plan tests
- [x] P8 dashboard — complexity on create/PATCH routes (isComplexity, invalid_complexity 400), source DTO/passthrough, client pickers (create+edit modals), `PlanDTO.suggestedComplexity` + plan.tsx "rates it X"; server tests
- [x] P9 docs — WORKFLOW.md.example (profiles frontmatter + slim body), root WORKFLOW.md slim body, CLAUDE.md invariants (6 write spots + complexity-profiles invariant)
- [x] P10 gates — build ✓ · 391 tests ✓ · typecheck ✓ · lint ✓ · format:check ✓ (added graphify-out/ to .prettierignore)

Follow-ups (manual): live e2e — create a `simple` ticket, confirm `dispatch` record (profile/effort/variant) in `logs_root/<id>/1/events.jsonl`; compare `IssueUsage` vs a standard ticket.

---

# TODO — LLM-assisted ticket Sequencing ("Sequence" tab)

Plan: `~/.claude/plans/act-as-senior-software-expressive-frog.md`
Defaults locked: Sequence tab · hybrid rank+blockedBy · approve→move to Todo · repo-aware LLM.

## P1 — Data model + dispatch enforcement ✓ (build + typecheck + tracker/core tests green)

- [x] `rank?: number` on `NormalizedIssue` (shared/src/issue.ts)
- [x] `rank` in `storedIssueSchema` (tracker/file/store.ts)
- [x] `IssuePatch`: `rank?: number|null` + `blockedBy?: Blocker[]` (tracker/tracker.ts)
- [x] adapter `toNormalized` rank spread; `updateIssue` rank+blockedBy patches (tracker/file/adapter.ts)
- [x] `sortForDispatch` rank-primary; rename `todoBlockedByNonTerminal` → `blockedByNonTerminal` (dispatch.ts)
- [x] `shouldDispatch` gate generalization (orchestrator.ts) + core index export
- [x] blocker liveness refresh `refreshBlockerStates` in `fetchCandidateIssues` (file adapter + memory)
- [x] board column sort by rank + `blocked_by`/`rank` DTOs (dashboard-source, client api.ts)
- [x] tests: dispatch.test.ts (rank/gate) + adapter round-trip + liveness refresh; fixed orchestrator blocker test

## P2 — Order-run backend ✓ (build + typecheck + new tests green)

- [x] `sdk-order-tools.ts` (+ extracted shared `askTool`/`ASK_SCHEMA`) + `validateOrderSubmission` (agent-backends)
- [x] `order-worker.ts` (core)
- [x] `order-prompt.ts` + `DEFAULT_ORDER_SYSTEM_PROMPT` (core)
- [x] `OrderRun`/`OrderProposal` types (shared) + `OrderStore`+`supportsOrderStore` (tracker) + `orders/<runId>.json` persistence + memory impl
- [x] `orderSchema` + register + `OrderConfig` (config/schema.ts)
- [x] tests: sdk-order-tools validation + OrderStore round-trip/reload

## P3 — Orchestrator lifecycle + commit ✓ (build + typecheck + 154 core tests green)

- [x] `state.orderRuns` + `PendingAsk.runId` + `OrderRunEntry`
- [x] startOrder/dispatchOrder/onOrderAsk/onOrderSubmit/onOrderWorkerExit/answerOrderQuestion/reRunOrder/cancelOrder/getOrder/listOrders
- [x] availableSlots / subscribeLogs / getSessionLogs / stop / switchProject + startPlan overlap guard
- [x] `approveOrder` → `commitOrder` (rank + edge-filtered blockedBy → acyclic by construction + move to entry lane). (Used `updateIssue` loop, not a separate `setSequence`.)
- [x] tests: order.test.ts (submit→ready, approve commits+moves, override drops edge, subset guards, self-correct submission)

## P4 — Dashboard API + server + DashboardSource ✓ (build + typecheck + 30 dashboard tests green)

- [x] DashboardSource: `startOrder/getOrder/listOrders/answerOrderQuestion/reRunOrder/approveOrder/cancelOrder` + `order` capability
- [x] server.ts: `/api/v1/orders` (POST/GET), `/:runId` (GET), `/answer|rerun|approve|cancel` (POST), `/:runId/logs` (SSE)
- [x] api.ts: `OrderDTO` types + client methods + `orderLogStream` + `Capabilities.order`
- [x] tests: order start/approve routing + capabilities

## P5 — Sequence tab UI ✓ (client build + typecheck green)

- [x] `sequence.tsx` (picker, 2-step stepper, SSE log via `orderLogStream`, native-DnD reorder list with rationale + blocked-by chips + drag warnings, approve/rerun/cancel, refresh-resume via listOrders)
- [x] exported `QuestionCard` from plan.tsx for reuse
- [x] `app.tsx` tab wiring (gated on `caps.order`); `styles.css` `.seq-*` block

## P6 — Docs + gates ✓

- [x] CLAUDE.md invariants update (5th write-spot `commitOrder`; `blockedBy` now live + liveness refresh; Sequence-mode summary)
- [x] `pnpm build && pnpm test (300) && pnpm typecheck && pnpm lint && pnpm format:check` — all green

## P7 — Surface dependencies/order on card + detail ✓ (build + typecheck + lint + format green)

- [x] Card (`board.tsx`): `#k` sequence pill in top-right (ordered vs not at a glance) + "⛓ needs SYM-x" dependency line under the title
- [x] Ticket detail (`modals.tsx`): read-only "Sequence" section — "#k in queue" pill + "blocked by" dependency chips (from detail, falls back to card values)
- [x] `styles.css`: `.pill.seq`, `.card-deps`, `.dep-icon`, `.seq-info`, `.seq-deps`
- (Data already flowed via `rank`/`blocked_by` on BoardIssueDTO + IssueDetailDTO from P1/P4.)

## P8 — "Apply (keep in Backlog)" + visibility fix ✓ (build + 301 tests + typecheck + lint + format green)

- [x] `approveOrder(runId, finalOrder?, release=true)` + `commitOrder(run, order, move)` — `release:false` commits rank+blockedBy but keeps tickets in Backlog (no state move, no scheduleTick)
- [x] `OrderRun.released` flag persisted (shared + store schema + client OrderDTO); approved banner reflects queued vs kept-in-Backlog
- [x] server route parses `release`; api client `approveOrder(runId, order?, release=true)`
- [x] sequence.tsx: second button **"Apply (keep in {Backlog})"** beside "Approve & queue"; shared `approve(runId, release)` helper
- [x] return field renamed `moved` → `applied`; tests updated (+ keep-in-backlog order test, +server release-flag assertions)
- Note: badges only appear AFTER commit (Apply/Approve) — a "ready" proposal writes nothing to tickets yet. That was the "nothing on cards" cause.

## Follow-ups / not yet done

- Manual end-to-end validation with a live claude-sdk agent + real repo (needs creds + a project) — see plan Verification §2-3.
- Optional Playwright smoke of the Sequence tab against a stub source (mirrors prior modal-redesign validation).

---

# TODO — Dashboard modal redesign (New Ticket · Ticket Detail · Projects) — DONE (prior session)

Plan: `~/.claude/plans/act-as-software-developer-twinkling-candle.md`

Decisions (locked): full-parity ticket detail (+backend); skip comment-source/type-badge; project
remove = unregister-only (keep disk, guard active).
Defaults: Assignee read-only from backend agent; Delete disabled while a session runs; re-point active
project = explicit confirm.

## Phase 1 — Backend (tracker → core → server) ✓ (builds + typechecks)

- [x] tracker: `deleteIssue`, `detachFromIssue` (store + adapter + interface + MemoryTracker)
- [x] core dashboard-source: `IssueDetailDTO.attachments`, expose in `getIssueDetail`
- [x] core dashboard-source: `deleteIssue`, `addAttachment`, `removeAttachment`
- [x] core dashboard-source: `removeProject`, `updateProject`
- [x] server: DELETE /issues/:id, POST+DELETE /issues/:id/attachments, DELETE+PATCH /projects/:id

## Phase 2 — Frontend API ✓

- [x] api.ts: deleteIssue, addAttachment, removeAttachment, removeProject, updateProject, refresh + DTO field

## Phase 3 — Frontend UI ✓ (builds + typechecks)

- [x] CreateTicketModal restyle (header/close, Agent subsection)
- [x] TicketModal: desc card, attachments, dispatch, overflow menu, assignee, updated, delete footer
- [x] ManageProjectsModal + switcher entry + app.tsx mount
- [x] styles.css additions

## Phase 4 — Tests + gates ✓

- [x] server.test.ts (delete/attachments/project update+remove) + tracker tests (delete/detach/attachments-on-normalized)
- [x] build ✓ · 233 tests ✓ · typecheck ✓ · lint ✓ · format:check ✓ (only pre-existing untracked `.codex/*.md` warn — not ours)
- [x] dark+light validation via Playwright against a stub source (no orchestrator/agents): New Ticket, Ticket detail, Manage Projects — all render faithfully in both themes

DONE. Screenshots: /tmp/sym-shots/{new-ticket,ticket,manage-projects}-{dark,light}.png

## Phase 5 — No preconfigured "default" project ✓ (build + 249 tests + typecheck + lint green)

- [x] Deleted on-disk dirs: demo, website, default (kept example-project, the active one)
- [x] `NullTracker` (inert, no disk) + runtime: file tracker with unset `project_id` → NullTracker;
      dropped the `?? 'default'` fallbacks (runtime + dashboard-source); `buildMcpConfig` skips when none
- [x] `capabilities.activeProject` flag; `closeProject` source method + `POST /projects/close`;
      `hasActiveProject` guards workspace `init()` at CLI boot
- [x] Dashboard empty-state ("No project open → Open / Create") + New-ticket gated; "Close project"
      button in Manage Projects; `WORKFLOW.md.example` no longer preconfigures `project_id: default`
- [x] Tests: NullTracker unit, runtime no-project, server close route; visually validated empty-state
