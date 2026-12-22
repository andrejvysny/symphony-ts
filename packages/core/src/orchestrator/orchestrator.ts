import { randomUUID } from 'node:crypto';
import {
  AGENT_DEFS,
  buildOrderSdkMcpServer,
  buildPlanSdkMcpServer,
  detectAgent,
  validateOrderSubmission,
  type AgentEvent,
  type AskQuestionInput,
  type CodingAgentBackend,
  type McpConfig,
  type OrderSubmission,
  type OrderToolDeps,
  type PlanToolDeps,
} from '@symphony/agent-backends';
import type {
  Blocker,
  ErrorCategory,
  Hold,
  IssueComplexity,
  IssuePlan,
  IssueUsage,
  NormalizedIssue,
  OrderProposal,
  OrderRun,
  OrderStatus,
  PlanAsk,
  PlanComment,
  PlanQuestion,
  PlanTextAnchor,
  ResumeCheckpoint,
} from '@symphony/shared';
import {
  type Tracker,
  supportsBoard,
  supportsComplexityWriter,
  supportsIssueWriter,
  supportsOrderStore,
  supportsPlanStore,
  uploadUrlToDiskPath,
} from '@symphony/tracker';
import type { SymphonyConfig } from '../config/resolve.js';
import { FactoryController } from '../factory/controller.js';
import { isCancelState } from '../factory/tickets.js';
import { TicketPipeline } from '../pipeline/controller.js';
import { StageRunner, type Stage, type StageHost } from '../pipeline/stages.js';
import { dispatchPreflight } from '../config/validate.js';
import {
  createSlotBudget,
  type SlotBudget,
  type SlotLease,
  type SlotMember,
} from '../host/slot-pool.js';
import { type Logger, noopLogger } from '../observability/logger.js';
import { PromptBuilder } from '../prompt/builder.js';
import {
  formatPlanAnswers,
  planAnswersPrompt,
  planInitialPrompt,
  planRevisionPrompt,
} from '../prompt/plan-prompt.js';
import type { IWorkspaceManager } from '../workspace/manager.js';
import {
  blockedByNonTerminal,
  hasRequiredFields,
  retryDelay,
  sortForDispatch,
} from './dispatch.js';
import { runOrderWorker, type OrderOutcome, type OrderRunControl } from './order-worker.js';
import { orderAnswersPrompt, orderInitialPrompt } from '../prompt/order-prompt.js';
import { runPlanWorker, type PlanOutcome, type PlanRunControl } from './plan-worker.js';
import {
  createState,
  EVENT_BUFFER_CAP,
  newRunningEntry,
  type OrchestratorState,
  type OrderRunEntry,
  type PlanRunEntry,
  type RunningEntry,
} from './state.js';
import { integrateUsage, resetTurnBaseline } from './token-accounting.js';
import { runWorker, type WorkerOutcome } from './worker.js';

export interface OrchestratorDeps {
  tracker: Tracker;
  backend: CodingAgentBackend;
  workspaceManager: IWorkspaceManager;
  config: SymphonyConfig;
  promptBuilder?: PromptBuilder;
  logger?: Logger;
  /** MCP servers (e.g. tracker_api) passed to every agent run. */
  mcpConfig?: McpConfig;
  /** Hot-reload hook: returns the latest config + prompt body, or null to keep current. */
  reload?: () => { config: SymphonyConfig; promptBody: string } | null;
  /** Rebuild the MCP tool executors when {@link reload} produced a new config (their captured
   *  settable states / escalation floor must track it). */
  mcpConfigFactory?: (config: SymphonyConfig) => McpConfig | undefined;
  /**
   * Shared process-global concurrency budget, when several orchestrators (one per open project) run
   * in one host process. Omitted ⇒ this instance builds and owns a PRIVATE budget sized from
   * `agent.max_concurrent_agents`/`max_concurrent_plans`, which is byte-for-byte the single-project
   * behavior. The injector owns pool registration; a self-built budget registers itself in `start()`.
   */
  slots?: SlotBudget;
  /** This orchestrator's key in the shared pools. Defaults to `tracker.project_id` (else `default`). */
  projectId?: string;
  /**
   * Sink for a rejection that ESCAPES the fire-and-forget poll/bootstrap chains (they are `void`ed,
   * so without this they land on the process-wide `unhandledRejection` net and kill a multi-project
   * host over one bad project). Omitted ⇒ the rejection is re-thrown, preserving the single-project
   * behavior exactly.
   */
  onFatal?: (err: unknown) => void;
  /** Injectable clock (tests). */
  now?: () => number;
}

/** How long a run may continue once its ticket is parked for review. */
const PARKED_GRACE_MS = 60_000;

type StopIntent = 'terminal' | 'nonactive' | 'stall' | 'manual';

/** Stall allowance multiplier for the pre-first-event setup phase (worktree clone / before_run). */
const SETUP_STALL_MULTIPLIER = 3;

/** Slack after a usage window's announced reset before dispatching again. */
const USAGE_RESET_MARGIN_MS = 60_000;
/** Sanity cap on a usage wait (weekly windows are the longest). */
const MAX_USAGE_WAIT_MS = 8 * 24 * 3_600_000;

export class Orchestrator {
  private readonly state: OrchestratorState = createState();
  // One orchestrator == one project for its whole lifetime: re-pointing a project's tracker or repo
  // is `ProjectHost.reopen` (a fresh instance), never a live swap.
  private readonly tracker: Tracker;
  private readonly backend: CodingAgentBackend;
  private readonly workspaceManager: IWorkspaceManager;
  private readonly logger: Logger;
  private readonly reload:
    | (() => { config: SymphonyConfig; promptBody: string } | null)
    | undefined;
  private readonly mcpConfigFactory:
    | ((config: SymphonyConfig) => McpConfig | undefined)
    | undefined;
  private readonly onFatal: ((err: unknown) => void) | undefined;
  private readonly now: () => number;
  /** The concurrency budget this orchestrator admits runs against (shared or self-owned). */
  private readonly slots: SlotBudget;
  /** True when {@link slots} was built here (single-project mode): we own its capacity + registration. */
  private readonly ownsBudget: boolean;
  /** This instance's key in the pools (per-project accounting + fairness). */
  private readonly projectId: string;
  private promptBuilder: PromptBuilder;
  private config: SymphonyConfig;
  /** Resolve an attachment asset URL to a local disk path so the agent can Read pasted screenshots. */
  private readonly resolveAttachmentPath = (url: string): string | null => {
    const dr = this.config.tracker.data_root;
    return dr ? uploadUrlToDiskPath(dr, url) : null;
  };
  private mcpConfig: McpConfig | undefined;
  private readonly stopIntents = new Map<string, StopIntent>();
  /** Operator-terminated issues held back from re-dispatch until moved/resumed. */
  private readonly paused = new Set<string>();
  /** Per-issue live-log subscribers (SSE). */
  private readonly logSubscribers = new Map<string, Set<(ev: AgentEvent) => void>>();
  /** Global board/state-change subscribers (SSE) — notified after every settled mutation. */
  private readonly boardSubscribers = new Set<() => void>();
  /** Issues whose auto-merge on accept hit a conflict; surfaced to the operator until resolved. */
  private readonly mergeFailures = new Map<
    string,
    { issue: NormalizedIssue; identifier: string; reason: string; at: number }
  >();
  private queue: Promise<unknown> = Promise.resolve();
  private running = false;
  private stopping = false;
  /**
   * Epoch ms until which the Claude usage window is exhausted (0 = open). While closed nothing new is
   * dispatched: every start would be refused, and each refusal would otherwise cost a ticket a retry.
   */
  private usageLimitedUntil = 0;
  /** Spec → verified code. Drives tickets through this orchestrator; see {@link FactoryController}. */
  readonly factory: FactoryController;
  readonly pipeline: TicketPipeline;
  readonly stages: StageRunner;
  /** One-time agent-binary detection result (populated at start). */
  private detection: { found: boolean; binary: string } | undefined;

  constructor(deps: OrchestratorDeps) {
    this.tracker = deps.tracker;
    this.backend = deps.backend;
    this.workspaceManager = deps.workspaceManager;
    this.config = deps.config;
    this.logger = deps.logger ?? noopLogger;
    this.reload = deps.reload;
    this.mcpConfigFactory = deps.mcpConfigFactory;
    this.onFatal = deps.onFatal;
    this.now = deps.now ?? (() => Date.now());
    this.projectId = deps.projectId ?? deps.config.tracker.project_id ?? 'default';
    this.ownsBudget = deps.slots === undefined;
    this.slots =
      deps.slots ??
      createSlotBudget({
        impl: deps.config.agent.max_concurrent_agents,
        plan: deps.config.agent.max_concurrent_plans,
      });
    this.promptBuilder =
      deps.promptBuilder ??
      new PromptBuilder(
        '',
        {
          review: deps.config.tracker.review_state,
          inProgress: deps.config.tracker.in_progress_state,
        },
        { resolveAttachmentPath: this.resolveAttachmentPath },
      );
    this.mcpConfig = deps.mcpConfig;
    const stageHost: StageHost = {
      backend: this.backend,
      logger: this.logger,
      now: this.now,
      config: () => this.config,
      enqueue: (fn) => this.enqueue(fn),
      wake: () => this.scheduleTick(0),
      acquireSlot: () => this.tryAcquirePlanSlot(),
      onAgentEvent: (entry, ev) => this.onAgentEvent(entry, ev),
      waitForUsageReset: (at) => this.waitForUsageReset(at),
    };
    const ticketHost = {
      ...stageHost,
      tracker: this.tracker,
      workspaceManager: this.workspaceManager,
      isTracked: (id: string) =>
        this.state.running.has(id) || this.state.claimed.has(id) || this.state.blocked.has(id),
      finalize: (issue: NormalizedIssue, state: string) => this.finalizeTerminal(issue, state),
    };
    this.stages = new StageRunner(stageHost);
    this.factory = new FactoryController(
      { ...ticketHost, mergeFailure: (id) => this.mergeFailures.get(id)?.reason },
      this.stages,
    );
    this.pipeline = new TicketPipeline(
      {
        ...ticketHost,
        block: (issue, reason) => this.block(issue, reason),
        suspended: (issue) => this.factory.suspends(issue),
        autoAccept: (issue) =>
          issue.factory ? this.config.factory.auto_accept : this.config.pipeline.auto_accept,
      },
      this.stages,
    );
  }

  /** This project's tracker — the dashboard reads through this. */
  currentTracker(): Tracker {
    return this.tracker;
  }

  /** The live resolved config (reflects the latest hot reload). */
  currentConfig(): SymphonyConfig {
    return this.config;
  }

  /**
   * Keep a SELF-OWNED budget's capacity in step with the live config (hot reload).
   * A shared, injected budget is the host's to size — never resized from one project's config.
   */
  private syncOwnedBudget(): void {
    if (!this.ownsBudget) return;
    this.slots.impl.setCapacity(this.config.agent.max_concurrent_agents);
    this.slots.plan.setCapacity(this.config.agent.max_concurrent_plans);
  }

  /**
   * This orchestrator's view for the shared pools: what it wants right now (so a saturated pool can
   * reserve the next free slot for a starving project) and how to wake it when a slot frees.
   * The host registers this on the pools when it injects a shared budget; a self-owned budget
   * registers it in {@link start} and drops it in {@link stop}.
   */
  slotMember(): SlotMember {
    return {
      demand: (kind) =>
        kind === 'impl'
          ? this.state.deferredImplDemand
          : this.state.pendingPlans.length + (this.stages.wantsSlot() ? 1 : 0),
      onSlotFreed: () => this.scheduleTick(0),
    };
  }

  // ---- public lifecycle ----

  start(): void {
    this.running = true;
    // Only a self-owned budget is ours to register on; with an injected one the host owns membership.
    if (this.ownsBudget) {
      const member = this.slotMember();
      this.slots.impl.register(this.projectId, member);
      this.slots.plan.register(this.projectId, member);
    }
    void this.enqueue(() => this.startupCleanup())
      .then(() => this.enqueue(() => this.migrateDroppedStates()))
      .then(() => this.enqueue(() => this.rehydratePersistedRunState()))
      .then(() => this.enqueue(() => this.reconcileInterruptedRuns()))
      .then(() => this.detectAgentBinary())
      // The bootstrap steps are individually defensive, but a throw in ANY of them (or in the
      // scheduleTick below) would otherwise escape this `void`ed chain as an unhandledRejection.
      .finally(() => this.scheduleTick(0))
      .catch((e: unknown) => this.reportFatal(e, 'bootstrap'));
  }

  /**
   * Route a rejection that escaped a fire-and-forget chain to {@link OrchestratorDeps.onFatal}.
   * With no sink configured, re-throw so the single-project process keeps its previous behavior
   * (the CLI's `unhandledRejection` handler reports and exits).
   */
  private reportFatal(err: unknown, phase: 'bootstrap' | 'poll'): void {
    this.logger.error({ phase, error: String(err) }, 'orchestrator chain failed');
    if (!this.onFatal) throw err;
    this.onFatal(err);
  }

  /**
   * Rebuild in-memory run state from what's persisted on issues, so a fresh process picks up where
   * the last one left off. (a) Holds: rebuild `paused`/`blocked` from the `held` marker — the gate
   * reads `issue.held` directly, but this keeps dashboard counts accurate and lets `unblock`/`resume`
   * find their entry. (b) Warm resume: seed the one-shot `restartResumes` + continuation count from an
   * active task's `resume` checkpoint so its next dispatch continues the agent session. Runs once at
   * startup + on project switch.
   */
  private async rehydratePersistedRunState(): Promise<void> {
    const tracker = this.tracker;
    if (!supportsBoard(tracker)) return;
    const active = new Set(this.config.tracker.active_states);
    try {
      for (const issue of await tracker.fetchAllIssues()) {
        // Holds: rebuild the paused/blocked maps so the dashboard reflects held tickets after restart.
        if (issue.held !== undefined) {
          if (issue.held.kind === 'paused') {
            this.paused.add(issue.id);
          } else {
            this.state.blocked.set(issue.id, {
              issue,
              identifier: issue.identifier,
              reason: issue.held.reason,
              blockedAt: this.now(),
            });
            this.state.claimed.add(issue.id);
          }
        }
        // Warm resume: seed the one-shot restart-resume + continuation count for an active,
        // NON-held task that was parked mid-flight, so its next poll dispatch resumes the session.
        if (issue.resume !== undefined && issue.held === undefined && active.has(issue.state)) {
          this.state.restartResumes.set(issue.id, issue.resume.sessionId);
          if (issue.resume.continuations > 0)
            this.state.continuations.set(issue.id, issue.resume.continuations);
        }
      }
    } catch (e) {
      this.logger.warn({ error: String(e) }, 'run-state rehydration failed; continuing');
    }
  }

  /**
   * Reconcile plan/order runs that were mid-flight when the process last stopped. In-memory
   * `planRuns`/`orderRuns` start empty on boot and are never rehydrated, so a run persisted in a
   * still-generating status (`planning`/`ordering`) has no live worker and would otherwise show a
   * permanently "spinning" card. Resolve each: `ready` when a plan/proposal was already produced,
   * else `failed` with an operator-facing note (re-run to continue). `awaiting_input` is left alone —
   * its persisted question is still answerable (pause-mode resumes; live-mode re-dispatches cold).
   * Runs once at startup (before the first poll) + on project switch.
   */
  private async reconcileInterruptedRuns(): Promise<void> {
    const tracker = this.tracker;
    if (supportsPlanStore(tracker) && supportsBoard(tracker)) {
      try {
        for (const issue of await tracker.fetchAllIssues()) {
          const st = issue.plan?.status;
          // `queued` too: the in-memory queue is empty at boot, so a persisted queued/planning run
          // has no live worker and must be resolved (else the card spins forever).
          if ((st !== 'planning' && st !== 'queued') || this.state.planRuns.has(issue.id)) continue;
          await this.persistPlan(issue.id, (p) => {
            const base = this.clearedPlan(p);
            if (p?.markdown) return { ...base, status: 'ready', pendingAsk: null };
            return {
              ...base,
              status: 'failed',
              pendingAsk: null,
              error: 'planning interrupted by restart — re-run to continue',
            };
          });
          this.logger.info(
            { issue_id: issue.id, issue_identifier: issue.identifier },
            'reconciled interrupted plan run',
          );
        }
      } catch (e) {
        this.logger.warn({ error: String(e) }, 'plan-run reconciliation failed; continuing');
      }
    }
    if (supportsOrderStore(tracker)) {
      try {
        for (const run of await tracker.listOrders()) {
          if (
            (run.status !== 'ordering' && run.status !== 'queued') ||
            this.state.orderRuns.has(run.runId)
          )
            continue;
          await this.persistOrder(run.runId, (p) => {
            const base = this.requireOrder(run.runId, p);
            if (p?.proposal) {
              const next = { ...base, status: 'ready' as const, pendingAsk: null };
              delete next.error;
              delete next.errorCategory;
              return next;
            }
            return {
              ...base,
              status: 'failed',
              pendingAsk: null,
              error: 'ordering interrupted by restart — re-run to continue',
            };
          });
          this.logger.info({ run_id: run.runId }, 'reconciled interrupted order run');
        }
      } catch (e) {
        this.logger.warn({ error: String(e) }, 'order-run reconciliation failed; continuing');
      }
    }
  }

  /** Detect the configured agent binary once at startup (PATH + capability probe). */
  private async detectAgentBinary(): Promise<void> {
    const { backend, command } = this.config.agent;
    const binary =
      backend === 'codex-cli'
        ? (command ?? 'codex')
        : backend === 'opencode-cli'
          ? (command ?? 'opencode')
          : (command ?? 'claude'); // claude-sdk + claude-cli both drive `claude`
    // Reuse the matching CLI def's probe spec (claude-sdk shares the claude-cli def's probes).
    const def = AGENT_DEFS[backend === 'claude-sdk' ? 'claude-cli' : backend];
    try {
      const result = await detectAgent({
        binary,
        ...(def?.versionArgs ? { versionArgs: def.versionArgs } : {}),
        ...(def?.helpArgs ? { helpArgs: def.helpArgs } : {}),
        ...(def?.capabilityFlags ? { capabilityFlags: def.capabilityFlags } : {}),
      });
      this.detection = { found: result.found, binary };
      if (!result.found) {
        this.logger.warn(
          { binary },
          'configured agent binary not found on PATH; dispatch will be skipped until resolved',
        );
      } else {
        this.logger.info(
          { binary, ...(result.version ? { version: result.version } : {}) },
          'agent binary detected',
        );
      }
    } catch (e) {
      // Detection must never crash startup; leave it undefined (preflight stays optimistic).
      this.logger.warn({ binary, error: String(e) }, 'agent detection failed; continuing');
    }
  }

  /** Remove workspaces for issues already in a terminal state (SPEC §8.6). */
  private async startupCleanup(): Promise<void> {
    try {
      const terminal = await this.tracker.fetchIssuesByStates(this.config.tracker.terminal_states);
      for (const issue of terminal) {
        await this.workspaceManager.cleanup(issue).catch(() => undefined);
      }
    } catch (e) {
      this.logger.warn({ error: String(e) }, 'startup terminal cleanup failed; continuing');
    }
  }

  /**
   * One-time migration for the simplified workflow: issues left in a now-removed active lane
   * ("Rework"/"Merging") are restated to the in-progress state so they aren't stranded in a hidden
   * board lane (rework is now In Progress + a `rework` label). Best-effort; runs at startup + switch.
   */
  private async migrateDroppedStates(): Promise<void> {
    const t = this.config.tracker;
    const target = t.in_progress_state;
    if (target === '' || !t.active_states.includes(target)) return;
    const tracker = this.tracker;
    if (!supportsBoard(tracker)) return;
    if (!supportsIssueWriter(tracker)) return;
    const known = new Set(
      [t.backlog_state, ...t.active_states, t.review_state, ...t.terminal_states].filter(Boolean),
    );
    try {
      for (const i of await tracker.fetchAllIssues()) {
        if (/^(rework|merging)$/i.test(i.state) && !known.has(i.state)) {
          await tracker.updateIssueState(i.id, target).catch(() => undefined);
          this.logger.info(
            { issue_id: i.id, issue_identifier: i.identifier, from: i.state, to: target },
            'migrated dropped-state issue to in-progress',
          );
        }
      }
    } catch (e) {
      this.logger.warn({ error: String(e) }, 'dropped-state migration failed; continuing');
    }
  }

  /**
   * Stop polling and abort every in-flight run. With `checkpoint`, each running IMPLEMENTATION entry
   * that did observable work writes a warm-resume checkpoint FIRST — the abort path
   * (`onWorkerExit` → `aborted`) deliberately skips `rememberResume`, so without this a host closing
   * a project would throw away the agent session and the next open would cold-restart the task.
   * Plan/order runs are read-only and carry no resumable work, so they need no checkpoint.
   */
  async stop(opts?: { checkpoint?: boolean }): Promise<void> {
    this.running = false;
    this.stopping = true;
    if (this.ownsBudget) {
      this.slots.impl.unregister(this.projectId);
      this.slots.plan.unregister(this.projectId);
    }
    if (this.state.tickTimer) clearTimeout(this.state.tickTimer);
    this.state.tickTimer = null;
    for (const r of this.state.retryAttempts.values()) clearTimeout(r.timer);
    this.state.retryAttempts.clear();
    if (opts?.checkpoint) {
      // Same predicate as the resume-on-failure path: a session is only worth resuming once a tool
      // ran (`rememberResume` itself no-ops when the run never reported a session id).
      for (const entry of this.state.running.values()) {
        if (this.sideEffectSeen(entry)) await this.rememberResume(entry);
      }
    }
    // Entries stay in their maps: each aborted worker's exit handler still runs (via the mutation
    // queue) and routes through releaseRun/releasePlanRun/releaseOrderRun, which is what returns the
    // concurrency slots to the pool. Nothing here removes an entry, so nothing here leaks a lease.
    for (const entry of this.state.running.values()) entry.abort.abort();
    for (const entry of this.state.planRuns.values()) entry.run.abort.abort();
    for (const entry of this.state.orderRuns.values()) entry.run.abort.abort();
    this.stages.stop();
    await this.pipeline.previews.stopAll();
    this.rejectAllPendingAsks('orchestrator stopping');
    // Persist the final in-flight token usage before draining. The aborted workers' exit handlers are
    // enqueued asynchronously and typically land AFTER this drain (then the CLI calls process.exit),
    // so their persistUsage never runs — flush here. Idempotent via `usageFlushed`, so if an exit
    // handler does run it won't double-count.
    for (const entry of this.state.running.values()) await this.persistUsage(entry, this.logger);
    for (const entry of this.state.planRuns.values())
      await this.persistUsage(entry.run, this.logger);
    await this.queue.catch(() => undefined);
  }

  /**
   * Suspend polling WITHOUT the terminal semantics of {@link stop}: in-flight runs keep going and
   * their exit handlers still take the normal retry/block path (so `stopping` is deliberately NOT
   * set). Pending retry timers are cancelled and their issues un-claimed, so {@link resumePolling}
   * re-dispatches them from the tracker instead of stranding them. Used by the host to drain a
   * project before closing it, and to park a project that hit a fatal error.
   */
  pausePolling(): void {
    this.running = false;
    if (this.state.tickTimer) clearTimeout(this.state.tickTimer);
    this.state.tickTimer = null;
    for (const [id, r] of this.state.retryAttempts) {
      clearTimeout(r.timer);
      this.state.claimed.delete(id);
    }
    this.state.retryAttempts.clear();
  }

  /** Undo {@link pausePolling} and poll immediately. */
  resumePolling(): void {
    this.running = true;
    this.scheduleTick(0);
  }

  /** In-flight runs of every kind (implementation + read-only plan/order). 0 ⇒ safe to tear down. */
  busyCount(): number {
    return (
      this.state.running.size +
      this.state.planRuns.size +
      this.state.orderRuns.size +
      this.stages.count()
    );
  }

  /** In-flight read-only PLAN runs (the dashboard's per-project activity row). */
  planRunCount(): number {
    return this.state.planRuns.size;
  }

  /** In-flight read-only ORDER/sequence runs (one per run, not per sequenced ticket). */
  orderRunCount(): number {
    return this.state.orderRuns.size;
  }

  /** Trigger an immediate poll cycle (coalesced). Returns when it completes. */
  async requestRefresh(): Promise<{ coalesced: boolean }> {
    if (this.state.pollCheckInProgress) return { coalesced: true };
    await this.enqueue(() => this.cycle());
    return { coalesced: false };
  }

  /** Run a single poll-and-dispatch cycle to completion (used by tests). */
  async runOnce(): Promise<void> {
    await this.enqueue(() => this.cycle());
  }

  /** Wait for the internal mutation queue to drain (test helper). */
  async settle(): Promise<void> {
    await this.queue.catch(() => undefined);
  }

  // ---- operator control (dashboard) ----

  /** Stop a running session and hold the issue back from re-dispatch. */
  async terminate(issueId: string): Promise<{ terminated: boolean }> {
    const stage = this.stages.get(issueId);
    if (stage) return this.terminateStage(stage);
    return this.enqueue(async () => {
      this.paused.add(issueId);
      await this.markHeld(issueId, 'paused', 'operator terminated');
      const retry = this.state.retryAttempts.get(issueId);
      if (retry) {
        clearTimeout(retry.timer);
        this.state.retryAttempts.delete(issueId);
        this.state.claimed.delete(issueId);
      }
      const judged = this.stages.live(new Set([issueId])).length > 0;
      if (judged) await this.pipeline.drop(issueId);
      const entry = this.state.running.get(issueId);
      if (!entry) return { terminated: judged };
      this.stopIntents.set(issueId, 'manual');
      // Abort propagates to the backend, which owns tmux kill-session (agent-neutral).
      entry.abort.abort();
      this.logger.info(
        { issue_id: issueId, issue_identifier: entry.identifier },
        'operator terminate requested',
      );
      return { terminated: true };
    });
  }

  /** Stop one of the pipeline's agents, in a way that does not start it again on the next poll. */
  private async terminateStage(stage: Stage): Promise<{ terminated: boolean }> {
    if (this.pipeline.skip(stage.key)) return { terminated: true };
    if (stage.issueId !== null) return this.terminate(stage.issueId);
    await this.factory.pause(stage.subject);
    stage.entry.abort.abort();
    return { terminated: true };
  }

  /** Terminate every running session. */
  async terminateAll(): Promise<{ terminated: number }> {
    const ids = [...this.state.running.keys(), ...this.stages.all().map((s) => s.key)];
    let n = 0;
    for (const id of ids) {
      const r = await this.terminate(id);
      if (r.terminated) n += 1;
    }
    return { terminated: n };
  }

  /** Allow a previously-terminated issue to be dispatched again. */
  resume(issueId: string): void {
    this.paused.delete(issueId);
    // Clear the durable hold too (serialized through the queue) so the next poll can re-dispatch.
    void this.enqueue(() => this.clearHeld(issueId));
  }

  /**
   * Clear a blocked issue (operator recovery) so the next poll can re-dispatch it. An issue
   * blocked on operator input (AskUserQuestion) or by the continuation cap otherwise stays
   * blocked+claimed until its tracker state leaves active (reconcileBlocked). This is the
   * manual escape hatch that does not require bouncing the ticket through another state.
   */
  async unblock(issueId: string): Promise<{ unblocked: boolean }> {
    return this.enqueue(async () => {
      const entry = this.state.blocked.get(issueId);
      if (!entry) return { unblocked: false };
      this.state.blocked.delete(issueId);
      this.state.claimed.delete(issueId);
      this.state.continuations.delete(issueId);
      await this.clearHeld(issueId);
      this.logger.info(
        { issue_id: issueId, issue_identifier: entry.identifier },
        'operator unblock requested; eligible for re-dispatch',
      );
      return { unblocked: true };
    });
  }

  // ---- plan mode (read-only "Plan" track on Backlog tickets) ----

  /** A plan run's current artifact for the dashboard (null when none / tracker has no plan store). */
  async getPlan(issueId: string): Promise<IssuePlan | null> {
    const tracker = this.tracker;
    return supportsPlanStore(tracker) ? tracker.getPlan(issueId) : null;
  }

  /** Test seam: the live plan run's tool executors (so tests can drive symphony_ask/submit_plan). */
  planRunDepsForTest(issueId: string): PlanToolDeps | undefined {
    return this.state.planRuns.get(issueId)?.deps;
  }

  /**
   * Launch a read-only planning run on a Backlog ticket. `customInstructions` is the operator's
   * optional free-text steer from the dashboard, folded into the agent's first-turn prompt.
   */
  async startPlan(
    issueId: string,
    customInstructions?: string,
  ): Promise<{ started: boolean; reason?: string; queued?: boolean }> {
    return this.enqueue(async () => {
      const gate = this.planPreconditions();
      if (gate) return { started: false, reason: gate };
      if (this.state.planRuns.has(issueId))
        return { started: false, reason: 'a plan run is already active' };
      if (this.state.pendingPlans.some((p) => p.key === issueId))
        return { started: true, queued: true }; // already parked — idempotent re-click
      for (const e of this.state.orderRuns.values())
        if (e.issueIds.includes(issueId))
          return { started: false, reason: 'this ticket is in an active ordering run' };
      const issue = await this.findIssueById(issueId);
      if (!issue) return { started: false, reason: 'issue not found' };
      const backlog = this.config.tracker.backlog_state;
      if (backlog && issue.state !== backlog)
        return { started: false, reason: `plan is only available for ${backlog} tickets` };
      const dispatch = async (lease: SlotLease): Promise<void> => {
        const fresh = (await this.findIssueById(issueId)) ?? issue;
        await this.persistPlan(issueId, (p) => ({
          ...this.clearedPlan(p),
          status: 'planning',
          pendingAsk: null,
        }));
        this.resume(issueId);
        this.dispatchPlan(fresh, { prompt: planInitialPrompt(fresh, customInstructions) }, lease);
      };
      const lease = this.tryAcquirePlanSlot();
      if (!lease) {
        await this.parkPlan(issueId, 'plan', dispatch, async () => {
          await this.persistPlan(issueId, (p) => ({
            ...this.clearedPlan(p),
            status: 'queued',
            pendingAsk: null,
          }));
        });
        return { started: true, queued: true };
      }
      try {
        await dispatch(lease);
      } catch (e) {
        lease.abandon(); // never installed on a run entry → give the slot back
        throw e;
      }
      return { started: true, queued: false };
    });
  }

  /** Answer the plan run's pending question (live → resume in-session; pause → re-dispatch). */
  async answerPlanQuestion(
    issueId: string,
    askId: string,
    answers: Record<string, string | string[]>,
  ): Promise<{ ok: boolean; reason?: string; queued?: boolean }> {
    return this.enqueue(async () => {
      const tracker = this.tracker;
      if (!supportsPlanStore(tracker))
        return { ok: false, reason: 'tracker does not support plans' };
      let matched: PlanQuestion[] | undefined;
      const updated = await this.persistPlan(issueId, (p) => {
        const base = this.basePlan(p);
        if (!base.pendingAsk || base.pendingAsk.id !== askId) return base; // stale / no pending → no-op
        matched = base.pendingAsk.questions;
        const answered: PlanAsk = {
          ...base.pendingAsk,
          answers,
          answeredAt: new Date(this.now()).toISOString(),
        };
        return { ...base, status: 'planning', pendingAsk: null, qa: [...base.qa, answered] };
      });
      if (!matched) return { ok: false, reason: 'no matching pending question' };
      // Live mode: the agent's symphony_ask is blocked on a promise — resolve it to continue in-session.
      const pending = this.state.pendingAsks.get(askId);
      if (pending) {
        this.state.pendingAsks.delete(askId);
        pending.resolve(formatPlanAnswers(matched, answers));
        this.emitBoardChanged();
        return { ok: true };
      }
      // Pause mode: the run ended when it asked — re-dispatch (or queue), resuming the session.
      if (this.state.planRuns.has(issueId)) return { ok: false, reason: 'plan run still active' };
      if (this.state.pendingPlans.some((p) => p.key === issueId)) return { ok: true, queued: true };
      const issue = await this.findIssueById(issueId);
      if (!issue) return { ok: false, reason: 'issue not found' };
      const sessionId = updated?.sessionId;
      const matchedQuestions = matched; // narrowed above (guarded !matched); const keeps the narrowing
      const dispatch = async (lease: SlotLease): Promise<void> => {
        const fresh = (await this.findIssueById(issueId)) ?? issue;
        this.dispatchPlan(
          fresh,
          {
            prompt: planAnswersPrompt(fresh, matchedQuestions, answers),
            ...(sessionId !== undefined ? { resumeSessionId: sessionId } : {}),
          },
          lease,
        );
      };
      const lease = this.tryAcquirePlanSlot();
      if (!lease) {
        await this.parkPlan(issueId, 'plan', dispatch, async () => {
          await this.persistPlan(issueId, (p) => ({ ...this.basePlan(p), status: 'queued' }));
        });
        this.emitBoardChanged();
        return { ok: true, queued: true };
      }
      try {
        await dispatch(lease);
      } catch (e) {
        lease.abandon(); // never installed on a run entry → give the slot back
        throw e;
      }
      this.emitBoardChanged();
      return { ok: true, queued: false };
    });
  }

  /** Re-run the plan agent to revise the plan, addressing the operator's open comments. */
  async revisePlan(issueId: string): Promise<{ ok: boolean; reason?: string; queued?: boolean }> {
    return this.enqueue(async () => {
      const tracker = this.tracker;
      if (!supportsPlanStore(tracker))
        return { ok: false, reason: 'tracker does not support plans' };
      if (this.state.planRuns.has(issueId))
        return { ok: false, reason: 'a plan run is already active' };
      if (this.state.pendingPlans.some((p) => p.key === issueId)) return { ok: true, queued: true };
      const plan = await tracker.getPlan(issueId);
      if (!plan?.markdown) return { ok: false, reason: 'no plan to revise' };
      const issue = await this.findIssueById(issueId);
      if (!issue) return { ok: false, reason: 'issue not found' };
      const unresolved = plan.comments.filter((c) => !c.resolved);
      const dispatch = async (lease: SlotLease): Promise<void> => {
        const fresh = (await this.findIssueById(issueId)) ?? issue;
        await this.persistPlan(issueId, (p) => ({ ...this.clearedPlan(p), status: 'planning' }));
        this.dispatchPlan(
          fresh,
          {
            prompt: planRevisionPrompt(fresh, unresolved),
            ...(plan.sessionId !== undefined ? { resumeSessionId: plan.sessionId } : {}),
          },
          lease,
        );
      };
      const lease = this.tryAcquirePlanSlot();
      if (!lease) {
        await this.parkPlan(issueId, 'plan', dispatch, async () => {
          await this.persistPlan(issueId, (p) => ({ ...this.clearedPlan(p), status: 'queued' }));
        });
        return { ok: true, queued: true };
      }
      try {
        await dispatch(lease);
      } catch (e) {
        lease.abandon(); // never installed on a run entry → give the slot back
        throw e;
      }
      return { ok: true, queued: false };
    });
  }

  /** Persist an operator's direct edit to the plan markdown. */
  async editPlan(issueId: string, markdown: string): Promise<{ ok: boolean; reason?: string }> {
    return this.enqueue(async () => {
      if (!supportsPlanStore(this.tracker))
        return { ok: false, reason: 'tracker does not support plans' };
      if (this.state.planRuns.has(issueId))
        return { ok: false, reason: 'cannot edit while a plan run is active' };
      await this.persistPlan(issueId, (p) => {
        const base = this.basePlan(p);
        return {
          ...base,
          markdown,
          editedByUser: true,
          status: base.status === 'approved' ? 'approved' : 'ready',
        };
      });
      this.emitBoardChanged();
      return { ok: true };
    });
  }

  /** Add an operator comment anchored to a span of the plan markdown. */
  async addPlanComment(
    issueId: string,
    anchor: PlanTextAnchor,
    body: string,
  ): Promise<{ id: string }> {
    return this.enqueue(async () => {
      const id = randomUUID();
      await this.persistPlan(issueId, (p) => {
        const base = this.basePlan(p);
        const comment: PlanComment = {
          id,
          at: new Date(this.now()).toISOString(),
          anchor,
          body,
          resolved: false,
          author: 'operator',
        };
        return { ...base, comments: [...base.comments, comment] };
      });
      this.emitBoardChanged();
      return { id };
    });
  }

  /** Resolve / reopen a plan comment. */
  async resolvePlanComment(
    issueId: string,
    commentId: string,
    resolved: boolean,
  ): Promise<{ ok: boolean }> {
    return this.enqueue(async () => {
      await this.persistPlan(issueId, (p) => {
        const base = this.basePlan(p);
        return {
          ...base,
          comments: base.comments.map((c) => (c.id === commentId ? { ...c, resolved } : c)),
        };
      });
      this.emitBoardChanged();
      return { ok: true };
    });
  }

  /** Approve a ready plan: move the ticket Backlog → entry lane so normal dispatch picks it up. */
  async approvePlan(issueId: string): Promise<{ approved: boolean; reason?: string }> {
    return this.enqueue(async () => {
      const tracker = this.tracker;
      if (!supportsPlanStore(tracker))
        return { approved: false, reason: 'tracker does not support plans' };
      if (this.state.planRuns.has(issueId))
        return { approved: false, reason: 'a plan run is still active' };
      const plan = await tracker.getPlan(issueId);
      if (!plan) return { approved: false, reason: 'no plan' };
      if (plan.pendingAsk) return { approved: false, reason: 'answer the pending question first' };
      if (!plan.markdown) return { approved: false, reason: 'no plan to approve' };
      await this.persistPlan(issueId, (p) => ({
        ...this.basePlan(p),
        status: 'approved',
        pendingAsk: null,
      }));
      // Apply the planning agent's complexity suggestion — atomically, and only when the operator
      // has not set an explicit rating (an operator-set complexity always wins).
      const suggested = plan.suggestedComplexity;
      if (suggested !== undefined && supportsComplexityWriter(this.tracker)) {
        try {
          await this.tracker.setComplexityIfUnset(issueId, suggested);
        } catch (e) {
          this.logger.warn(
            { issue_id: issueId, error: String(e) },
            'approve: applying suggested complexity failed',
          );
        }
      }
      const target = this.config.tracker.active_states[0];
      if (target && supportsIssueWriter(this.tracker)) {
        try {
          await this.tracker.updateIssueState(issueId, target);
        } catch (e) {
          this.logger.warn(
            { issue_id: issueId, error: String(e) },
            'approve: move to entry lane failed',
          );
        }
      }
      this.resume(issueId);
      this.scheduleTick(0);
      return { approved: true };
    });
  }

  /** Abort a live plan run (or clear a parked/awaiting plan when no run is active). */
  async cancelPlan(issueId: string): Promise<{ cancelled: boolean }> {
    return this.enqueue(async () => {
      this.rejectPendingAsksFor(issueId, 'plan cancelled');
      const dequeued = this.dequeuePending(issueId);
      const entry = this.state.planRuns.get(issueId);
      if (entry) {
        entry.run.abort.abort(); // onPlanWorkerExit finalizes status
        return { cancelled: true };
      }
      await this.persistPlan(issueId, (p) =>
        p
          ? { ...this.clearedPlan(p), status: p.markdown ? 'ready' : 'failed', pendingAsk: null }
          : this.basePlan(p),
      );
      this.emitBoardChanged();
      return { cancelled: dequeued };
    });
  }

  // ---- plan run internals ----

  private planPreconditions(): string | null {
    if (this.config.agent.backend !== 'claude-sdk')
      return 'plan mode requires the claude-sdk backend';
    if (!supportsPlanStore(this.tracker)) return 'the active tracker does not support plans';
    return null;
  }

  /** A fresh base plan when none exists yet; returns the existing plan unchanged otherwise. */
  private basePlan(p: IssuePlan | undefined): IssuePlan {
    if (p) return p;
    const ts = new Date(this.now()).toISOString();
    return { status: 'planning', qa: [], comments: [], revision: 0, createdAt: ts, updatedAt: ts };
  }

  /** Like {@link basePlan}, but drops a prior failure's error fields — used when (re)starting a run. */
  private clearedPlan(p: IssuePlan | undefined): IssuePlan {
    const base = { ...this.basePlan(p) };
    delete base.error;
    delete base.errorCategory;
    return base;
  }

  /** Read-modify-write the issue's plan (best-effort; no-op if the tracker has no plan store). */
  private async persistPlan(
    issueId: string,
    fn: (p: IssuePlan | undefined) => IssuePlan,
  ): Promise<IssuePlan | undefined> {
    const tracker = this.tracker;
    if (!supportsPlanStore(tracker)) return undefined;
    try {
      return await tracker.updatePlan(issueId, fn);
    } catch (e) {
      this.logger.warn({ issue_id: issueId, error: String(e) }, 'failed to persist plan');
      return undefined;
    }
  }

  private async findIssueById(issueId: string): Promise<NormalizedIssue | undefined> {
    const tracker = this.tracker;
    if (!supportsBoard(tracker)) return undefined;
    return (await tracker.fetchAllIssues().catch(() => [])).find((i) => i.id === issueId);
  }

  private rejectPendingAsksFor(issueId: string, reason: string): void {
    for (const [askId, p] of this.state.pendingAsks) {
      if (p.issueId !== issueId) continue;
      this.state.pendingAsks.delete(askId);
      try {
        p.reject(new Error(reason));
      } catch {
        /* an already-settled promise must not break teardown */
      }
    }
  }

  private rejectPendingAsksForRun(runId: string, reason: string): void {
    for (const [askId, p] of this.state.pendingAsks) {
      if (p.runId !== runId) continue;
      this.state.pendingAsks.delete(askId);
      try {
        p.reject(new Error(reason));
      } catch {
        /* an already-settled promise must not break teardown */
      }
    }
  }

  private rejectAllPendingAsks(reason: string): void {
    for (const [, p] of this.state.pendingAsks) {
      try {
        p.reject(new Error(reason));
      } catch {
        /* ignore */
      }
    }
    this.state.pendingAsks.clear();
  }

  /**
   * Launch a plan run: build the per-run plan MCP server (closures over this run) and stream it.
   * `lease` is the read-only pool slot the caller took synchronously; it is installed + claimed here
   * (this method has no `await`, so the slot is owned by a live entry the instant it is granted).
   */
  private dispatchPlan(
    issue: NormalizedIssue,
    opts: { prompt: string; resumeSessionId?: string },
    lease: SlotLease,
  ): void {
    const run = newRunningEntry(issue, 0, this.now());
    run.lease = lease;
    lease.claim();
    const control: PlanRunControl = { submitted: false, parkedAskId: null };
    const entry: PlanRunEntry = { run, control, mode: this.config.plan.qa_mode };
    this.state.planRuns.set(issue.id, entry);

    const deps: PlanToolDeps = {
      ask: (questions) => this.onPlanAsk(issue.id, entry, questions),
      submitPlan: (markdown, _summary, complexity) =>
        this.onPlanSubmit(issue.id, entry, markdown, complexity),
    };
    entry.deps = deps;
    const planMcp: McpConfig = { sdkServers: () => buildPlanSdkMcpServer(deps) };

    const log = this.logger.child({ issue_id: issue.id, issue_identifier: issue.identifier });
    log.info({ ...(opts.resumeSessionId ? { resuming: true } : {}) }, 'dispatching plan run');

    const ctx = {
      issue,
      prompt: opts.prompt,
      signal: run.abort.signal,
      emit: (ev: AgentEvent) => this.onAgentEvent(run, ev),
      onSession: (sid: string) => {
        run.sessionId = sid;
      },
      onWorktree: (p: string) => {
        run.workspacePath = p;
      },
      control,
      ...(opts.resumeSessionId !== undefined ? { resumeSessionId: opts.resumeSessionId } : {}),
    };

    void runPlanWorker(
      {
        workspaceManager: this.workspaceManager,
        backend: this.backend,
        config: this.config,
        mcpConfig: planMcp,
      },
      ctx,
    ).then(
      (outcome) => this.enqueue(() => this.onPlanWorkerExit(issue.id, outcome)),
      (err) =>
        this.enqueue(() => this.onPlanWorkerExit(issue.id, { kind: 'failed', error: String(err) })),
    );
  }

  /** Normalize the agent's `symphony_ask` input into persisted {@link PlanQuestion}s (id-assigned). */
  private toPlanQuestions(questions: AskQuestionInput[]): PlanQuestion[] {
    return questions.map((q) => ({
      id: randomUUID(),
      header: q.header,
      question: q.question,
      multiSelect: q.multiSelect ?? false,
      ...(q.options !== undefined
        ? {
            options: q.options.map((o) => ({
              label: o.label,
              ...(o.description !== undefined ? { description: o.description } : {}),
              ...(o.recommended !== undefined ? { recommended: o.recommended } : {}),
            })),
          }
        : {}),
    }));
  }

  /** Executor for the agent's `symphony_ask` tool: persist the question, then block (live) or park (pause). */
  private async onPlanAsk(
    issueId: string,
    entry: PlanRunEntry,
    questions: AskQuestionInput[],
  ): Promise<string> {
    const askId = randomUUID();
    const planQuestions = this.toPlanQuestions(questions);
    const ask: PlanAsk = {
      id: askId,
      at: new Date(this.now()).toISOString(),
      questions: planQuestions,
    };
    await this.persistPlan(issueId, (p) => ({
      ...this.basePlan(p),
      status: 'awaiting_input',
      pendingAsk: ask,
    }));
    this.emitBoardChanged();
    if (entry.mode === 'live') {
      return new Promise<string>((resolve, reject) => {
        this.state.pendingAsks.set(askId, { issueId, resolve, reject });
      });
    }
    // Pause mode: record, return the tool result, then end the run on the next tick so the transcript
    // stays well-formed (tool_use + tool_result) and the session resumes cleanly on answer.
    entry.control.parkedAskId = askId;
    setTimeout(() => entry.run.abort.abort(), 0);
    return 'Questions recorded. Stop here — the operator will answer, then you will be re-prompted with their answers.';
  }

  /** Executor for the agent's `symphony_submit_plan` tool: persist the plan, then end the run. */
  private async onPlanSubmit(
    issueId: string,
    entry: PlanRunEntry,
    markdown: string,
    complexity?: IssueComplexity,
  ): Promise<string> {
    await this.persistPlan(issueId, (p) => {
      // The suggestion tracks the agent's LATEST submission (operator markdown edits never touch
      // it); a revision that omits it drops the stale rating rather than carrying it forward.
      const base = { ...this.basePlan(p) };
      delete base.suggestedComplexity;
      return {
        ...base,
        status: 'ready',
        markdown,
        editedByUser: false,
        pendingAsk: null,
        revision: base.revision + 1,
        ...(complexity !== undefined ? { suggestedComplexity: complexity } : {}),
        // A revision can rewrite the text a comment was anchored to; drop those orphaned comments
        // silently (the anchor's exact quote no longer appears in the new plan).
        comments: base.comments.filter((c) => markdown.includes(c.anchor.exact)),
      };
    });
    entry.control.submitted = true;
    this.emitBoardChanged();
    setTimeout(() => entry.run.abort.abort(), 0);
    return 'Plan recorded for operator review.';
  }

  private async onPlanWorkerExit(issueId: string, outcome: PlanOutcome): Promise<void> {
    // Removes the entry AND returns its read-only pool slot (which wakes the other projects).
    const entry = this.releasePlanRun(issueId);
    if (!entry) return;
    this.scheduleTick(0); // freed a plan slot: drain the next queued plan / resume impl
    this.rejectPendingAsksFor(issueId, 'plan run ended');
    this.state.totals.secondsRunning += (this.now() - entry.run.startedAt) / 1000;
    const log = this.logger.child({ issue_id: issueId, issue_identifier: entry.run.identifier });
    // Fold plan-run tokens into the ticket's usage (best-effort), same path as execution runs.
    await this.persistUsage(entry.run, log);
    // Carry the session forward for revisions / pause-mode resume.
    if (entry.run.sessionId) {
      const sid = entry.run.sessionId;
      await this.persistPlan(issueId, (p) => ({ ...this.basePlan(p), sessionId: sid }));
    }
    switch (outcome.kind) {
      case 'ready':
        log.info({}, 'plan ready for review');
        break;
      case 'parked':
        log.info({}, 'plan parked for operator input (pause mode)');
        break;
      case 'aborted':
        await this.persistPlan(issueId, (p) => ({
          ...this.basePlan(p),
          status: p?.markdown ? 'ready' : 'failed',
          pendingAsk: null,
        }));
        log.info({}, 'plan run aborted/cancelled');
        break;
      case 'failed':
        await this.persistPlan(issueId, (p) => ({
          ...this.clearedPlan(p),
          status: 'failed',
          pendingAsk: null,
          error: outcome.error,
          ...(outcome.category !== undefined ? { errorCategory: outcome.category } : {}),
        }));
        log.warn(
          { error: outcome.error, ...(outcome.category ? { category: outcome.category } : {}) },
          'plan run failed',
        );
        break;
    }
    this.emitBoardChanged();
  }

  // ---- sequence mode (the "Order" track: LLM-ordered SUBSET of Backlog tickets) ----

  /** The order run artifact for the dashboard, or null when none / tracker has no order store. */
  async getOrder(runId: string): Promise<OrderRun | null> {
    return supportsOrderStore(this.tracker) ? this.tracker.getOrder(runId) : null;
  }

  /** All order runs for the active project (newest-first); empty when the tracker has no order store. */
  async listOrders(): Promise<OrderRun[]> {
    return supportsOrderStore(this.tracker) ? this.tracker.listOrders() : [];
  }

  /** Test seam: the live ordering run's tool executors (so tests can drive ask/submit_order). */
  orderRunDepsForTest(runId: string): OrderToolDeps | undefined {
    return this.state.orderRuns.get(runId)?.deps;
  }

  private orderPreconditions(): string | null {
    if (!this.config.order.enabled) return 'the sequence feature is disabled';
    if (this.config.agent.backend !== 'claude-sdk')
      return 'sequencing requires the claude-sdk backend';
    if (!supportsOrderStore(this.tracker)) return 'the active tracker does not support sequencing';
    return null;
  }

  /** A fresh base order run when none exists yet; returns the existing run unchanged otherwise. */
  private requireOrder(runId: string, p: OrderRun | undefined): OrderRun {
    if (p) return p;
    const ts = new Date(this.now()).toISOString();
    return {
      runId,
      status: 'ordering',
      selected: [],
      qa: [],
      revision: 0,
      createdAt: ts,
      updatedAt: ts,
    };
  }

  /** Read-modify-write the order run (best-effort; auto-stamps updatedAt). */
  private async persistOrder(
    runId: string,
    fn: (p: OrderRun | undefined) => OrderRun,
  ): Promise<OrderRun | undefined> {
    const tracker = this.tracker;
    if (!supportsOrderStore(tracker)) return undefined;
    try {
      return await tracker.updateOrder(runId, (prev) => ({
        ...fn(prev),
        updatedAt: new Date(this.now()).toISOString(),
      }));
    } catch (e) {
      this.logger.warn({ run_id: runId, error: String(e) }, 'failed to persist order run');
      return undefined;
    }
  }

  /** Re-fetch the run's selected issues by their snapshotted ids (dropping any that no longer exist). */
  private async resolveOrderIssues(run: OrderRun): Promise<NormalizedIssue[]> {
    if (!supportsBoard(this.tracker)) return [];
    const all = await this.tracker.fetchAllIssues().catch(() => []);
    const byId = new Map(all.map((i) => [i.id, i]));
    const out: NormalizedIssue[] = [];
    for (const ref of run.selected) {
      const i = byId.get(ref.id);
      if (i) out.push(i);
    }
    return out;
  }

  /**
   * Launch a read-only ordering run over a SUBSET of Backlog tickets. Validates the subset (all exist,
   * all in Backlog, 2..max), reserves a slot, persists an `ordering` artifact, and dispatches.
   */
  async startOrder(
    ticketIds: string[],
    customInstructions?: string,
  ): Promise<{ started: boolean; runId?: string; reason?: string; queued?: boolean }> {
    return this.enqueue(async () => {
      const gate = this.orderPreconditions();
      if (gate) return { started: false, reason: gate };
      const ids = [...new Set(ticketIds)];
      if (ids.length < 2)
        return { started: false, reason: 'select at least 2 tickets to sequence' };
      if (ids.length > this.config.order.max_subset_size)
        return {
          started: false,
          reason: `select at most ${this.config.order.max_subset_size} tickets`,
        };
      if (!supportsBoard(this.tracker))
        return { started: false, reason: 'tracker does not support board reads' };
      const all = await this.tracker.fetchAllIssues().catch(() => []);
      const byId = new Map(all.map((i) => [i.id, i]));
      const backlog = this.config.tracker.backlog_state;
      const issues: NormalizedIssue[] = [];
      for (const id of ids) {
        const issue = byId.get(id);
        if (!issue) return { started: false, reason: `ticket ${id} not found` };
        if (backlog && issue.state !== backlog)
          return { started: false, reason: `${issue.identifier} is not in ${backlog}` };
        if (this.state.running.has(id) || this.state.planRuns.has(id))
          return { started: false, reason: `${issue.identifier} is busy in another run` };
        issues.push(issue);
      }
      for (const e of this.state.orderRuns.values())
        if (e.issueIds.some((id) => ids.includes(id)))
          return { started: false, reason: 'a selected ticket is already in another ordering run' };

      const runId = randomUUID();
      const sorted = sortForDispatch(issues);
      const instructions = customInstructions?.trim();
      const ts = new Date(this.now()).toISOString();
      const artifact = (status: OrderStatus): OrderRun => ({
        runId,
        status,
        selected: sorted.map((i) => ({ id: i.id, identifier: i.identifier, title: i.title })),
        ...(instructions ? { customInstructions: instructions } : {}),
        qa: [],
        revision: 0,
        createdAt: ts,
        updatedAt: ts,
      });
      const dispatch = async (lease: SlotLease): Promise<void> => {
        await this.persistOrder(runId, () => artifact('ordering'));
        this.dispatchOrder(
          runId,
          sorted,
          {
            prompt: orderInitialPrompt(sorted, instructions),
            ...(instructions !== undefined ? { customInstructions: instructions } : {}),
          },
          lease,
        );
      };
      // No plan slot → park in the queue; else dispatch inline (same call depth as a direct run).
      const lease = this.tryAcquirePlanSlot();
      if (!lease) {
        await this.parkPlan(runId, 'order', dispatch, async () => {
          await this.persistOrder(runId, () => artifact('queued'));
        });
        this.emitBoardChanged();
        return { started: true, runId, queued: true };
      }
      try {
        await dispatch(lease);
      } catch (e) {
        lease.abandon(); // never installed on a run entry → give the slot back
        throw e;
      }
      this.emitBoardChanged();
      return { started: true, runId, queued: false };
    });
  }

  /** Answer the ordering run's pending question (live → resume in-session; pause → re-dispatch). */
  async answerOrderQuestion(
    runId: string,
    askId: string,
    answers: Record<string, string | string[]>,
  ): Promise<{ ok: boolean; reason?: string; queued?: boolean }> {
    return this.enqueue(async () => {
      if (!supportsOrderStore(this.tracker))
        return { ok: false, reason: 'tracker does not support sequencing' };
      let matched: PlanQuestion[] | undefined;
      const updated = await this.persistOrder(runId, (p) => {
        const base = this.requireOrder(runId, p);
        if (!base.pendingAsk || base.pendingAsk.id !== askId) return base; // stale / no pending → no-op
        matched = base.pendingAsk.questions;
        const answered: PlanAsk = {
          ...base.pendingAsk,
          answers,
          answeredAt: new Date(this.now()).toISOString(),
        };
        return { ...base, status: 'ordering', pendingAsk: null, qa: [...base.qa, answered] };
      });
      if (!matched) return { ok: false, reason: 'no matching pending question' };
      const pending = this.state.pendingAsks.get(askId);
      if (pending) {
        this.state.pendingAsks.delete(askId);
        pending.resolve(formatPlanAnswers(matched, answers));
        this.emitBoardChanged();
        return { ok: true };
      }
      // Pause mode: re-dispatch (or queue), resuming the session with the answers.
      if (this.state.orderRuns.has(runId))
        return { ok: false, reason: 'ordering run still active' };
      if (this.state.pendingPlans.some((p) => p.key === runId)) return { ok: true, queued: true };
      if (!updated) return { ok: false, reason: 'order run not found' };
      const issues = await this.resolveOrderIssues(updated);
      if (issues.length < 2) return { ok: false, reason: 'fewer than 2 selected tickets remain' };
      const resumeSessionId = updated.sessionId;
      const orderInstructions = updated.customInstructions;
      const matchedQuestions = matched; // narrowed above (guarded !matched); const keeps the narrowing
      const dispatch = async (lease: SlotLease): Promise<void> => {
        const sorted = sortForDispatch(issues);
        this.dispatchOrder(
          runId,
          sorted,
          {
            prompt: orderAnswersPrompt(matchedQuestions, answers),
            ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
            ...(orderInstructions !== undefined ? { customInstructions: orderInstructions } : {}),
          },
          lease,
        );
      };
      const lease = this.tryAcquirePlanSlot();
      if (!lease) {
        await this.parkPlan(runId, 'order', dispatch, async () => {
          await this.persistOrder(runId, (p) => ({
            ...this.requireOrder(runId, p),
            status: 'queued',
          }));
        });
        this.emitBoardChanged();
        return { ok: true, queued: true };
      }
      try {
        await dispatch(lease);
      } catch (e) {
        lease.abandon(); // never installed on a run entry → give the slot back
        throw e;
      }
      this.emitBoardChanged();
      return { ok: true, queued: false };
    });
  }

  /** Re-run the ordering agent (fresh analysis, optionally with new instructions; resumes the session). */
  async reRunOrder(
    runId: string,
    customInstructions?: string,
  ): Promise<{ ok: boolean; reason?: string; queued?: boolean }> {
    return this.enqueue(async () => {
      const gate = this.orderPreconditions();
      if (gate) return { ok: false, reason: gate };
      if (this.state.orderRuns.has(runId))
        return { ok: false, reason: 'an ordering run is already active' };
      if (this.state.pendingPlans.some((p) => p.key === runId)) return { ok: true, queued: true };
      if (!supportsOrderStore(this.tracker))
        return { ok: false, reason: 'tracker does not support sequencing' };
      const run = await this.tracker.getOrder(runId);
      if (!run) return { ok: false, reason: 'order run not found' };
      if (run.status === 'approved')
        return { ok: false, reason: 'this order was already approved' };
      const issues = await this.resolveOrderIssues(run);
      if (issues.length < 2) return { ok: false, reason: 'fewer than 2 selected tickets remain' };
      const instructions = customInstructions?.trim() || run.customInstructions;
      const resumeSessionId = run.sessionId;
      const dispatch = async (lease: SlotLease): Promise<void> => {
        await this.persistOrder(runId, (p) => {
          const base = this.requireOrder(runId, p);
          const next: OrderRun = { ...base, status: 'ordering', pendingAsk: null };
          delete next.error;
          delete next.errorCategory;
          return next;
        });
        const sorted = sortForDispatch(issues);
        this.dispatchOrder(
          runId,
          sorted,
          {
            prompt: orderInitialPrompt(sorted, instructions),
            ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
            ...(instructions !== undefined ? { customInstructions: instructions } : {}),
          },
          lease,
        );
      };
      const lease = this.tryAcquirePlanSlot();
      if (!lease) {
        await this.parkPlan(runId, 'order', dispatch, async () => {
          await this.persistOrder(runId, (p) => ({
            ...this.requireOrder(runId, p),
            status: 'queued',
          }));
        });
        this.emitBoardChanged();
        return { ok: true, queued: true };
      }
      try {
        await dispatch(lease);
      } catch (e) {
        lease.abandon(); // never installed on a run entry → give the slot back
        throw e;
      }
      this.emitBoardChanged();
      return { ok: true, queued: false };
    });
  }

  /**
   * Approve a ready order: commit `rank` + `blockedBy` onto each selected ticket so the resolved
   * sequence + dependencies become visible and drive dispatch. `release` (default true) also moves the
   * batch Backlog → entry lane so it runs immediately; `release:false` records the order but KEEPS the
   * tickets in Backlog (the badges show, but nothing dispatches until they're moved to the entry lane).
   * `finalOrder` is the operator's (possibly drag-reordered) order; absent → the agent's proposal.
   * Dependency edges are filtered to those consistent with the final linear order → acyclic by construction.
   */
  async approveOrder(
    runId: string,
    finalOrder?: string[],
    release = true,
  ): Promise<{
    approved: boolean;
    reason?: string;
    applied?: number;
    skipped?: string[];
    released?: boolean;
  }> {
    return this.enqueue(async () => {
      const tracker = this.tracker;
      if (!supportsOrderStore(tracker))
        return { approved: false, reason: 'tracker does not support sequencing' };
      if (this.state.orderRuns.has(runId))
        return { approved: false, reason: 'an ordering run is still active' };
      const run = await tracker.getOrder(runId);
      if (!run) return { approved: false, reason: 'order run not found' };
      if (run.pendingAsk) return { approved: false, reason: 'answer the pending question first' };
      if (!run.proposal) return { approved: false, reason: 'no proposed order to approve' };

      // Final order = operator override (sanitized to the selected set) or the agent proposal; any
      // selected id missing from the override is appended in proposal order (never silently dropped).
      const selectedIds = new Set(run.selected.map((s) => s.id));
      const source = finalOrder && finalOrder.length > 0 ? finalOrder : run.proposal.order;
      const order: string[] = [];
      const seen = new Set<string>();
      for (const id of source)
        if (selectedIds.has(id) && !seen.has(id)) {
          order.push(id);
          seen.add(id);
        }
      for (const id of run.proposal.order)
        if (selectedIds.has(id) && !seen.has(id)) {
          order.push(id);
          seen.add(id);
        }
      const edited =
        finalOrder !== undefined && JSON.stringify(order) !== JSON.stringify(run.proposal.order);

      const result = await this.commitOrder(run, order, release);
      await this.persistOrder(runId, (p) => {
        const base = this.requireOrder(runId, p);
        const prop = base.proposal ?? run.proposal!;
        return {
          ...base,
          status: 'approved',
          released: release,
          pendingAsk: null,
          proposal: { ...prop, order, editedByUser: edited || prop.editedByUser === true },
        };
      });
      if (release) this.scheduleTick(0);
      this.emitBoardChanged();
      return {
        approved: true,
        applied: result.applied,
        skipped: result.skipped,
        released: release,
      };
    });
  }

  /**
   * Commit the resolved order: for each ticket at index k write `rank = k` and `blockedBy` (the
   * proposal's edges into it, FILTERED to blockers that precede it in `order` → acyclic by
   * construction). When `move` is true, also move it Backlog → entry lane (queue it for dispatch);
   * otherwise it stays in Backlog with the order recorded. Re-reads live state to skip tickets that
   * drifted out of Backlog or were deleted (reported back). Best-effort per ticket.
   */
  private async commitOrder(
    run: OrderRun,
    order: string[],
    move: boolean,
  ): Promise<{ applied: number; skipped: string[] }> {
    const tracker = this.tracker;
    if (!supportsIssueWriter(tracker)) return { applied: 0, skipped: [] };
    const proposalEdges = new Map((run.proposal?.tickets ?? []).map((t) => [t.id, t.blockedBy]));
    const position = new Map(order.map((id, idx) => [id, idx]));
    const all = supportsBoard(tracker) ? await tracker.fetchAllIssues().catch(() => []) : [];
    const byId = new Map(all.map((i) => [i.id, i]));
    const backlog = this.config.tracker.backlog_state;
    const entryLane = this.config.tracker.active_states[0];
    const skipped: string[] = [];
    let applied = 0;
    for (let k = 0; k < order.length; k++) {
      const id = order[k] as string;
      const issue = byId.get(id);
      if (!issue) {
        skipped.push(id);
        continue;
      }
      if (backlog && issue.state !== backlog) {
        skipped.push(issue.identifier);
        continue;
      }
      const blockedBy: Blocker[] = (proposalEdges.get(id) ?? [])
        .filter((b) => {
          const bp = position.get(b);
          return b !== id && bp !== undefined && bp < k;
        })
        .map((b) => byId.get(b))
        .filter((bi): bi is NormalizedIssue => bi !== undefined)
        .map((bi) => ({ id: bi.id, identifier: bi.identifier, state: bi.state }));
      try {
        await tracker.updateIssue(id, { rank: k, blockedBy });
        if (move && entryLane) await tracker.updateIssueState(id, entryLane);
        applied += 1;
      } catch (e) {
        this.logger.warn(
          { issue_id: id, error: String(e) },
          'commitOrder: failed to commit/move ticket',
        );
        skipped.push(issue.identifier);
      }
    }
    return { applied, skipped };
  }

  /** Abort a live ordering run (or clear a parked/awaiting run when none is active). */
  async cancelOrder(runId: string): Promise<{ cancelled: boolean }> {
    return this.enqueue(async () => {
      this.rejectPendingAsksForRun(runId, 'ordering cancelled');
      const dequeued = this.dequeuePending(runId);
      const entry = this.state.orderRuns.get(runId);
      if (entry) {
        entry.run.abort.abort(); // onOrderWorkerExit finalizes status
        return { cancelled: true };
      }
      await this.persistOrder(runId, (p) =>
        p
          ? {
              ...this.requireOrder(runId, p),
              status: p.proposal ? 'ready' : 'failed',
              pendingAsk: null,
            }
          : this.requireOrder(runId, p),
      );
      this.emitBoardChanged();
      return { cancelled: dequeued };
    });
  }

  // ---- order run internals ----

  /** Launch an ordering run: build the per-run order MCP server (closures over this run) and stream it. */
  private dispatchOrder(
    runId: string,
    issues: NormalizedIssue[],
    opts: { prompt: string; resumeSessionId?: string; customInstructions?: string },
    lease: SlotLease,
  ): void {
    const anchor = issues[0] as NormalizedIssue;
    // Synthetic issue whose id === runId so live-log routing (onAgentEvent → logSubscribers by
    // issue.id) keys by the RUN, not a ticket; the real anchor is passed to the worker separately.
    const syntheticIssue: NormalizedIssue = {
      ...anchor,
      id: runId,
      identifier: `order:${runId.slice(0, 8)}`,
    };
    const run = newRunningEntry(syntheticIssue, 0, this.now());
    // Same contract as dispatchPlan: install + claim the slot before anything can await.
    run.lease = lease;
    lease.claim();
    const control: OrderRunControl = { submitted: false, parkedAskId: null };
    const entry: OrderRunEntry = {
      runId,
      issueIds: issues.map((i) => i.id),
      run,
      control,
      mode: this.config.order.qa_mode,
      ...(opts.customInstructions !== undefined
        ? { customInstructions: opts.customInstructions }
        : {}),
    };
    this.state.orderRuns.set(runId, entry);

    const selectedIds = new Set(issues.map((i) => i.id));
    const deps: OrderToolDeps = {
      ask: (questions) => this.onOrderAsk(runId, entry, questions),
      submitOrder: (submission) => this.onOrderSubmit(runId, entry, selectedIds, submission),
    };
    entry.deps = deps;
    const orderMcp: McpConfig = { sdkServers: () => buildOrderSdkMcpServer(deps) };

    const log = this.logger.child({ run_id: runId });
    log.info(
      { tickets: issues.length, ...(opts.resumeSessionId ? { resuming: true } : {}) },
      'dispatching ordering run',
    );

    const ctx = {
      runId,
      anchorIssue: anchor,
      prompt: opts.prompt,
      signal: run.abort.signal,
      emit: (ev: AgentEvent) => this.onAgentEvent(run, ev),
      onSession: (sid: string) => {
        run.sessionId = sid;
      },
      onWorktree: (p: string) => {
        run.workspacePath = p;
      },
      control,
      ...(opts.resumeSessionId !== undefined ? { resumeSessionId: opts.resumeSessionId } : {}),
    };

    void runOrderWorker(
      {
        workspaceManager: this.workspaceManager,
        backend: this.backend,
        config: this.config,
        mcpConfig: orderMcp,
      },
      ctx,
    ).then(
      (outcome) => this.enqueue(() => this.onOrderWorkerExit(runId, outcome)),
      (err) =>
        this.enqueue(() => this.onOrderWorkerExit(runId, { kind: 'failed', error: String(err) })),
    );
  }

  /** Executor for the agent's `symphony_ask` tool on an ordering run: block (live) or park (pause). */
  private async onOrderAsk(
    runId: string,
    entry: OrderRunEntry,
    questions: AskQuestionInput[],
  ): Promise<string> {
    const askId = randomUUID();
    const ask: PlanAsk = {
      id: askId,
      at: new Date(this.now()).toISOString(),
      questions: this.toPlanQuestions(questions),
    };
    await this.persistOrder(runId, (p) => ({
      ...this.requireOrder(runId, p),
      status: 'awaiting_input',
      pendingAsk: ask,
    }));
    this.emitBoardChanged();
    if (entry.mode === 'live') {
      return new Promise<string>((resolve, reject) => {
        this.state.pendingAsks.set(askId, { runId, resolve, reject });
      });
    }
    entry.control.parkedAskId = askId;
    setTimeout(() => entry.run.abort.abort(), 0);
    return 'Questions recorded. Stop here — the operator will answer, then you will be re-prompted with their answers.';
  }

  /** Executor for `symphony_submit_order`: validate + persist the proposal, then end the run. */
  private async onOrderSubmit(
    runId: string,
    entry: OrderRunEntry,
    selectedIds: Set<string>,
    submission: OrderSubmission,
  ): Promise<{ ok: boolean; text: string }> {
    const err = validateOrderSubmission(submission, selectedIds);
    if (err)
      return { ok: false, text: `${err} Call symphony_submit_order again with a corrected order.` };
    const proposal: OrderProposal = {
      order: submission.order,
      tickets: submission.tickets.map((t) => ({
        id: t.id,
        blockedBy: t.blockedBy,
        rationale: t.rationale,
      })),
      summary: submission.summary,
    };
    await this.persistOrder(runId, (p) => {
      const base = this.requireOrder(runId, p);
      return { ...base, status: 'ready', proposal, pendingAsk: null, revision: base.revision + 1 };
    });
    entry.control.submitted = true;
    this.emitBoardChanged();
    setTimeout(() => entry.run.abort.abort(), 0);
    return { ok: true, text: 'Order recorded for operator review.' };
  }

  private async onOrderWorkerExit(runId: string, outcome: OrderOutcome): Promise<void> {
    // Removes the entry AND returns its read-only pool slot (which wakes the other projects).
    const entry = this.releaseOrderRun(runId);
    if (!entry) return;
    this.scheduleTick(0); // freed a plan slot: drain the next queued plan / resume impl
    this.rejectPendingAsksForRun(runId, 'ordering run ended');
    this.state.totals.secondsRunning += (this.now() - entry.run.startedAt) / 1000;
    const log = this.logger.child({ run_id: runId });
    // Carry the session forward for re-runs / pause-mode resume. (Tokens are folded into global
    // totals by onAgentEvent; an ordering run has no single ticket to attribute per-issue usage to.)
    if (entry.run.sessionId) {
      const sid = entry.run.sessionId;
      await this.persistOrder(runId, (p) => ({ ...this.requireOrder(runId, p), sessionId: sid }));
    }
    switch (outcome.kind) {
      case 'ready':
        log.info({}, 'order ready for review');
        break;
      case 'parked':
        log.info({}, 'order parked for operator input (pause mode)');
        break;
      case 'aborted':
        await this.persistOrder(runId, (p) => ({
          ...this.requireOrder(runId, p),
          status: p?.proposal ? 'ready' : 'failed',
          pendingAsk: null,
        }));
        log.info({}, 'order run aborted/cancelled');
        break;
      case 'failed':
        await this.persistOrder(runId, (p) => {
          const base = this.requireOrder(runId, p);
          const next: OrderRun = {
            ...base,
            status: 'failed',
            pendingAsk: null,
            error: outcome.error,
          };
          delete next.errorCategory;
          if (outcome.category !== undefined) next.errorCategory = outcome.category;
          return next;
        });
        log.warn({ error: outcome.error }, 'order run failed');
        break;
    }
    this.emitBoardChanged();
  }

  /** Subscribe to a running session's live events; replays the buffer first. Returns unsubscribe. */
  subscribeLogs(issueId: string, cb: (ev: AgentEvent) => void): () => void {
    const entry =
      this.state.running.get(issueId) ??
      this.state.planRuns.get(issueId)?.run ??
      this.state.orderRuns.get(issueId)?.run ??
      this.stages.get(issueId)?.entry;
    if (entry) for (const ev of entry.eventBuffer) cb(ev);
    let set = this.logSubscribers.get(issueId);
    if (!set) {
      set = new Set();
      this.logSubscribers.set(issueId, set);
    }
    set.add(cb);
    return () => {
      const s = this.logSubscribers.get(issueId);
      if (s) {
        s.delete(cb);
        if (s.size === 0) this.logSubscribers.delete(issueId);
      }
    };
  }

  /** Subscribe to global board/state changes (SSE). Returns unsubscribe. */
  subscribeBoard(cb: () => void): () => void {
    this.boardSubscribers.add(cb);
    return () => {
      this.boardSubscribers.delete(cb);
    };
  }

  private emitBoardChanged(): void {
    for (const cb of this.boardSubscribers) {
      try {
        cb();
      } catch {
        /* a dead subscriber must not break the others */
      }
    }
  }

  /** Snapshot of a session's buffered events (execution or plan run). */
  getSessionLogs(issueId: string): AgentEvent[] {
    const entry =
      this.state.running.get(issueId) ??
      this.state.planRuns.get(issueId)?.run ??
      this.state.orderRuns.get(issueId)?.run ??
      this.stages.get(issueId)?.entry;
    return entry?.eventBuffer.slice() ?? [];
  }

  /** List currently-running sessions for the dashboard. */
  listSessions(): SessionInfo[] {
    const stages = this.stages.all().map((s) => ({
      ...this.sessionInfo(s.entry, s.step),
      issue_id: s.key,
      subject_issue_id: s.issueId,
    }));
    return [
      ...[...this.state.running.values()].map((e) => this.sessionInfo(e, 'implementer')),
      ...stages,
    ];
  }

  private sessionInfo(e: RunningEntry, role: string): SessionInfo {
    const todos = latestTodos(e.eventBuffer);
    return {
      issue_id: e.issue.id,
      subject_issue_id: e.issue.id,
      role,
      issue_identifier: e.identifier,
      state: e.issue.state,
      session_id: e.sessionId,
      tmux_session: e.tmuxSession,
      pid: e.pid,
      backend: this.backend.kind,
      started_at: new Date(e.startedAt).toISOString(),
      last_event: e.lastEvent,
      last_event_at: e.lastEventAt !== null ? new Date(e.lastEventAt).toISOString() : null,
      last_action: lastActionLabel(e.eventBuffer),
      turn_count: e.turnCount,
      continuation_count: this.state.continuations.get(e.issue.id) ?? 0,
      workspace_path: e.workspacePath,
      tokens: {
        input_tokens: e.tokens.inputTokens,
        output_tokens: e.tokens.outputTokens,
        total_tokens: e.tokens.totalTokens,
        cache_read_tokens: e.tokens.cacheReadTokens,
        cache_creation_tokens: e.tokens.cacheCreationTokens,
        cost_usd: e.tokens.costUsd,
      },
      todos,
      todo_progress: todos
        ? { done: todos.filter((t) => t.status === 'completed').length, total: todos.length }
        : null,
    };
  }

  /** Static run-wide constants the dashboard renders (capacity, caps, backend). */
  runtimeInfo(): RuntimeInfo {
    return {
      backend: this.backend.kind,
      branch_prefix: this.config.workspace.branch_prefix,
      max_concurrent_agents: this.config.agent.max_concurrent_agents,
      max_concurrent_plans: this.config.agent.max_concurrent_plans,
      poll_interval_ms: this.config.polling.interval_ms,
      max_turns: this.config.agent.max_turns,
      max_continuations: this.config.agent.max_continuations,
      stall_timeout_ms: this.config.agent.stall_timeout_ms,
      active_states: this.config.tracker.active_states,
      terminal_states: this.config.tracker.terminal_states,
      review_state: this.config.tracker.review_state,
      backlog_state: this.config.tracker.backlog_state,
      in_progress_state: this.config.tracker.in_progress_state,
      workspace_mode: this.config.workspace.mode,
    };
  }

  // ---- serial mutation queue ----

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    // Every mutation runs through enqueue; notify board subscribers once it settles so the dashboard
    // refetches live (SSE) instead of waiting for its poll.
    this.queue = next.then(
      () => this.emitBoardChanged(),
      () => this.emitBoardChanged(),
    );
    return next;
  }

  // ---- tick scheduling ----

  private scheduleTick(delayMs: number): void {
    if (!this.running) return;
    if (this.state.tickTimer) clearTimeout(this.state.tickTimer);
    this.state.tickTimer = setTimeout(() => {
      void this.enqueue(() => this.cycle())
        // `finally` first so a failed cycle still reschedules the next poll; the trailing `catch`
        // then keeps the rejection off the process-wide unhandledRejection net.
        .finally(() => {
          if (this.running) this.scheduleTick(this.config.polling.interval_ms);
        })
        .catch((e: unknown) => this.reportFatal(e, 'poll'));
    }, delayMs);
  }

  // ---- the poll-and-dispatch cycle ----

  private async cycle(): Promise<void> {
    this.state.pollCheckInProgress = true;
    try {
      this.refreshConfig();
      await this.reconcile();

      const pre = dispatchPreflight(this.config, this.detection);
      if (!pre.ok) {
        this.logger.warn({ errors: pre.errors }, 'dispatch preflight failed; skipping dispatch');
        return;
      }

      if (this.usageLimitedUntil > this.now()) return;

      let candidates: NormalizedIssue[];
      try {
        candidates = await this.tracker.fetchCandidateIssues();
      } catch (e) {
        this.logger.warn({ error: String(e) }, 'fetchCandidateIssues failed; skipping tick');
        return;
      }

      // Read-only plan/order runs get their own pool AND dispatch priority: drain the plan queue
      // before implementation so (in single_dir) queued plans run in the gap a finished impl leaves,
      // and the next impl waits until they finish (localImplCapacity is 0 while plans are queued/live).
      await this.drainPlanQueue();
      this.stages.beginTick();
      // The factory looks last: a ticket the pipeline just held may stop its whole run.
      if (supportsBoard(this.tracker))
        await this.pipeline.tick(await this.tracker.fetchAllIssues());
      await this.factory.tick();

      // Gate order matters: reject the ticket on the per-state caps/holds FIRST, so a ticket that
      // isn't dispatchable here never consumes a slot another project could have used. Only then take
      // the slot — synchronously, before dispatch()'s first await, so the acquire is atomic.
      this.state.deferredImplDemand = 0;
      // Rework goes first: finishing beats starting, and in single_dir the next ticket would build on
      // work that was rejected.
      const reworked = (i: NormalizedIssue): number => (i.pipeline?.findings ? 0 : 1);
      const queue = sortForDispatch(candidates).sort((a, b) => reworked(a) - reworked(b));
      for (const issue of queue) {
        if (!this.shouldDispatch(issue)) continue;
        const lease = this.tryAcquireImplSlot();
        if (!lease) {
          // Signal the pool that this project is starved, so it reserves the next freed slot for us.
          this.state.deferredImplDemand = 1;
          break;
        }
        await this.dispatch(issue, 0, lease);
      }
    } finally {
      this.state.pollCheckInProgress = false;
    }
  }

  /** Pick up a changed configuration now instead of at the next poll. */
  async applyConfig(): Promise<void> {
    await this.enqueue(async () => this.refreshConfig());
    this.scheduleTick(0);
  }

  private refreshConfig(): void {
    if (!this.reload) return;
    const next = this.reload();
    if (!next) return;
    const cur = this.config;
    const r = next.config;
    // Project/repo scope (tracker.project_id/data_root + workspace.mode/repo/root + logs_root) is
    // pinned for this instance's lifetime — changing it means `ProjectHost.reopen` (a fresh
    // orchestrator over a fresh tracker + workspace manager). A hot reload applies everything else —
    // agent, polling, states, hooks, prompt — but never re-points the project or workspace topology
    // out from under the live tracker/workspace manager (a plain config swap wouldn't rebuild them).
    this.config = {
      ...r,
      logs_root: cur.logs_root,
      tracker: {
        ...r.tracker,
        ...(cur.tracker.project_id !== undefined ? { project_id: cur.tracker.project_id } : {}),
        ...(cur.tracker.data_root !== undefined ? { data_root: cur.tracker.data_root } : {}),
      },
      workspace: {
        ...r.workspace,
        mode: cur.workspace.mode,
        root: cur.workspace.root,
        ...(cur.workspace.repo !== undefined ? { repo: cur.workspace.repo } : {}),
      },
    };
    this.promptBuilder = new PromptBuilder(
      next.promptBody,
      {
        review: this.config.tracker.review_state,
        inProgress: this.config.tracker.in_progress_state,
      },
      { resolveAttachmentPath: this.resolveAttachmentPath },
    );
    // Rebuild the MCP config so the tool executors' captured config (settable states, the
    // escalation floor = agent.default_profile) tracks the reload — the worker resolves profiles
    // from the live config, and a stale executor floor would disagree with it. Runs only on an
    // actual file change (reload() returned a new config).
    if (this.mcpConfigFactory) this.mcpConfig = this.mcpConfigFactory(this.config);
    // A hot reload can change the concurrency caps; a self-owned pool must follow them.
    this.syncOwnedBudget();
  }

  // ---- run teardown (the ONLY places a run leaves its map) ----

  /**
   * Remove a running implementation entry and return its concurrency slot. Every removal from
   * `state.running` goes through here — a removal that skipped it would leak a global slot.
   */
  private releaseRun(issueId: string): RunningEntry | undefined {
    const entry = this.state.running.get(issueId);
    if (!entry) return undefined;
    this.state.running.delete(issueId);
    entry.lease?.release();
    return entry;
  }

  /** {@link releaseRun} for the read-only plan track (keyed by issue id). */
  private releasePlanRun(issueId: string): PlanRunEntry | undefined {
    const entry = this.state.planRuns.get(issueId);
    if (!entry) return undefined;
    this.state.planRuns.delete(issueId);
    entry.run.lease?.release();
    return entry;
  }

  /** {@link releaseRun} for the read-only Sequence track (keyed by run id). */
  private releaseOrderRun(runId: string): OrderRunEntry | undefined {
    const entry = this.state.orderRuns.get(runId);
    if (!entry) return undefined;
    this.state.orderRuns.delete(runId);
    entry.run.lease?.release();
    return entry;
  }

  // ---- dispatch decisions ----

  /**
   * This project's own structural clamp on IMPLEMENTATION runs (the writers — {@link worker}),
   * pool-free. In single_dir the agent works directly in the ONE shared repo dir, so impl runs
   * 1-at-a-time AND never overlaps a read-only plan/order run in that dir; a non-empty plan queue also
   * holds impl back so queued plans drain FIRST (plan priority). In worktree each impl run gets its own
   * worktree, so the clamp is just this project's `max_concurrent_agents` (never above the pool's own
   * capacity) minus what it already runs.
   */
  private localImplCapacity(): number {
    if (this.config.workspace.mode === 'single_dir') {
      const planBusy =
        this.state.planRuns.size > 0 ||
        this.state.orderRuns.size > 0 ||
        this.state.pendingPlans.length > 0 ||
        this.stages.needsRepo();
      return this.state.running.size > 0 || planBusy ? 0 : 1;
    }
    const cap = Math.min(this.config.agent.max_concurrent_agents, this.slots.impl.capacity());
    return Math.max(cap - this.state.running.size, 0);
  }

  /**
   * Free IMPLEMENTATION slots for this project: the local clamp AND this project's fairness-adjusted
   * share of the (possibly shared) global pool. A read-only HINT for reporting/park decisions —
   * admission always goes through {@link tryAcquireImplSlot}, whose acquire is synchronous and
   * therefore atomic across orchestrators. Public so a host/dashboard can render free capacity.
   */
  availableImplSlots(): number {
    return Math.min(this.localImplCapacity(), this.slots.impl.availableFor(this.projectId));
  }

  /**
   * This project's own structural clamp on READ-ONLY plan/order runs. These runs never write the tree
   * (permissionMode:'plan'), so they get their OWN pool of size `max_concurrent_plans` (an order run
   * holds ONE slot regardless of how many tickets it sequences). In single_dir they still share the one
   * repo dir with the writer, so no plan may START while an implementation runs (exclusivity); once
   * impl is idle, up to the cap run in parallel. In worktree the pool is fully independent of
   * implementation runs.
   */
  private localPlanCapacity(): number {
    if (this.config.workspace.mode === 'single_dir' && this.state.running.size > 0) return 0;
    const cap = Math.min(this.config.agent.max_concurrent_plans, this.slots.plan.capacity());
    const running = this.state.planRuns.size + this.state.orderRuns.size + this.stages.count();
    return Math.max(cap - running, 0);
  }

  /** Free READ-ONLY plan/order slots for this project. A hint, like {@link availableImplSlots}. */
  availablePlanSlots(): number {
    return Math.min(this.localPlanCapacity(), this.slots.plan.availableFor(this.projectId));
  }

  /**
   * Take one implementation slot, or null when this project has no room (local clamp) or the pool
   * won't grant one. SYNCHRONOUS by contract: callers must acquire before their first `await`.
   */
  private tryAcquireImplSlot(): SlotLease | null {
    return this.localImplCapacity() > 0 ? this.slots.impl.tryAcquire(this.projectId) : null;
  }

  /**
   * {@link tryAcquireImplSlot} for the read-only plan/order pool. The granted slot is only *owned*
   * once `dispatchPlan`/`dispatchOrder` installs it on a run entry, so every call site wraps its
   * dispatch closure and calls `lease.abandon()` if it throws first (a no-op once claimed).
   */
  private tryAcquirePlanSlot(): SlotLease | null {
    return this.localPlanCapacity() > 0 ? this.slots.plan.tryAcquire(this.projectId) : null;
  }

  /**
   * Dispatch queued plan/order runs (FIFO) up to the free read-only pool. Called before the impl loop
   * in {@link cycle} (plan priority) and re-run whenever a slot frees (worker exit → scheduleTick(0)).
   * The slot is taken BEFORE the entry is shifted off the queue, so a failed dispatch gives it back
   * (`abandon` — a no-op once the run entry claimed it).
   */
  private async drainPlanQueue(): Promise<void> {
    for (;;) {
      if (this.state.pendingPlans.length === 0) break;
      const lease = this.tryAcquirePlanSlot();
      if (!lease) break;
      const next = this.state.pendingPlans.shift();
      if (!next) {
        lease.abandon();
        break;
      }
      try {
        await next.dispatch(lease);
      } catch (e) {
        lease.abandon();
        this.logger.warn({ key: next.key, error: String(e) }, 'queued plan dispatch failed');
      }
    }
  }

  /** Remove a parked plan/order from the queue (cancel path). Returns true if one was removed. */
  private dequeuePending(key: string): boolean {
    const before = this.state.pendingPlans.length;
    this.state.pendingPlans = this.state.pendingPlans.filter((p) => p.key !== key);
    return this.state.pendingPlans.length < before;
  }

  /**
   * Park a plan/order dispatch in the queue (persisting `queued` via `persistQueued` so the UI reflects
   * it). Called ONLY when {@link tryAcquirePlanSlot} returned null — the immediate-dispatch path stays
   * inline at each call site (`const lease = tryAcquirePlanSlot(); if (!lease) park; else await
   * dispatch(lease)`), so a directly dispatched run fires its worker at the same call depth as a
   * non-queued run and the operator flow's timing is unchanged. `dispatch` is re-invoked verbatim at
   * drain time, with the slot the drain loop acquired. Deduped by `key`.
   */
  private async parkPlan(
    key: string,
    kind: 'plan' | 'order',
    dispatch: (lease: SlotLease) => Promise<void>,
    persistQueued: () => Promise<void>,
  ): Promise<void> {
    if (this.state.pendingPlans.some((p) => p.key === key)) return;
    await persistQueued();
    this.state.pendingPlans.push({ key, kind, dispatch });
  }

  private runningCountForState(state: string): number {
    let n = 0;
    for (const e of this.state.running.values()) if (e.issue.state === state) n += 1;
    return n;
  }

  private maxForState(state: string): number {
    const byState = this.config.agent.max_concurrent_agents_by_state[state.toLowerCase()];
    return byState ?? this.config.agent.max_concurrent_agents;
  }

  private shouldDispatch(issue: NormalizedIssue): boolean {
    const active = new Set(this.config.tracker.active_states);
    const terminal = new Set(this.config.tracker.terminal_states);
    if (!hasRequiredFields(issue)) return false;
    if (!active.has(issue.state) || terminal.has(issue.state)) return false;
    if (this.state.running.has(issue.id)) return false;
    if (this.state.claimed.has(issue.id)) return false;
    if (this.state.blocked.has(issue.id)) return false;
    if (this.paused.has(issue.id)) return false;
    // Durable hold backstop: the paused/blocked maps above are in-memory only (lost on restart);
    // the persisted `held` marker gates dispatch even for a fresh process that never held the ticket.
    if (issue.held !== undefined) return false;
    if (this.runningCountForState(issue.state) >= this.maxForState(issue.state)) return false;
    // Sequencing dependency gate: skip a ticket whose blockers are not all terminal. Independent
    // ready tickets later in the sort still dispatch (the loop continues, not breaks). `blockedBy`
    // is `[]` for non-sequenced tickets, so this is inert until the Sequence feature populates it.
    if (blockedByNonTerminal(issue, terminal)) return false;
    if (!this.factory.mayDispatch(issue)) return false;
    // A blocker that is Done but whose merge conflicted is NOT in the base branch yet: its dependent
    // would build on code that is missing the very thing it depends on.
    if (issue.blockedBy.some((b) => this.mergeFailures.has(b.id))) return false;
    return true;
  }

  /**
   * On a fresh pickup from the entry lane, immediately move the issue to the configured in-progress
   * state so the board reflects that an agent is working (instead of the card lingering in the entry
   * lane until the agent moves it). Awaited (the orchestrator is the single file writer, so this
   * serializes with the agent's later writes) so the board-changed event fires only after the write
   * lands and the dashboard refetches the in-progress state. Scoped to the entry state only — never
   * stomps agent-advanced states on continuations/restarts. If the write fails, the local view
   * self-corrects on the next reconcile and the agent still moves the issue itself.
   */
  private async markInProgressOnPickup(issue: NormalizedIssue, entry: RunningEntry): Promise<void> {
    const t = this.config.tracker;
    const target = t.in_progress_state;
    const entryState = t.active_states[0];
    if (
      target === '' ||
      entryState === undefined ||
      issue.state !== entryState ||
      issue.state === target ||
      !t.active_states.includes(target)
    )
      return;
    if (!supportsIssueWriter(this.tracker)) return;
    const tracker = this.tracker;
    // Reflect locally first so per-state counting + reconcile see the in-progress state immediately.
    entry.issue.state = target;
    try {
      await tracker.updateIssueState(issue.id, target);
    } catch (e: unknown) {
      this.logger.warn(
        { issue_id: issue.id, issue_identifier: issue.identifier, error: String(e) },
        'auto-move to in-progress on pickup failed; agent will move it instead',
      );
    }
  }

  /**
   * Persist this worker run's accumulated tokens/cost onto the issue, ADDED to any usage already
   * recorded on the task, so continuation/retry re-dispatches accumulate. Best-effort — a tracker
   * without the writer, or a transient failure, must never break the run. This is the orchestrator's
   * 4th (and only metadata) tracker write-spot (see CLAUDE.md Invariants).
   */
  private async persistUsage(entry: RunningEntry, log: Logger): Promise<void> {
    // Accumulates prior+delta, so it must run at most once per run — a stop-flush and the worker's
    // exit handler can both reach here; the flag makes the second call a no-op (no double-count).
    if (entry.usageFlushed) return;
    const t = entry.tokens;
    if (
      t.inputTokens === 0 &&
      t.outputTokens === 0 &&
      t.totalTokens === 0 &&
      t.cacheReadTokens === 0 &&
      t.cacheCreationTokens === 0 &&
      t.costUsd === 0
    )
      return;
    if (!supportsIssueWriter(this.tracker)) return;
    const tracker = this.tracker;
    const prior = entry.issue.usage;
    const cost = (prior?.costUsd ?? 0) + t.costUsd;
    const cacheRead = (prior?.cacheReadTokens ?? 0) + t.cacheReadTokens;
    const cacheCreation = (prior?.cacheCreationTokens ?? 0) + t.cacheCreationTokens;
    const usage: IssueUsage = {
      inputTokens: (prior?.inputTokens ?? 0) + t.inputTokens,
      outputTokens: (prior?.outputTokens ?? 0) + t.outputTokens,
      totalTokens: (prior?.totalTokens ?? 0) + t.totalTokens,
      ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
      ...(cacheCreation > 0 ? { cacheCreationTokens: cacheCreation } : {}),
      ...(cost > 0 ? { costUsd: cost } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    };
    // Carry forward in-memory so a continuation re-dispatch of this same issue object accumulates.
    entry.issue.usage = usage;
    entry.usageFlushed = true;
    try {
      await tracker.updateIssue(entry.issue.id, { usage });
    } catch (e: unknown) {
      log.warn({ error: String(e) }, 'failed to persist task token usage');
    }
  }

  /**
   * Start a worker for `issue`. `lease` is the concurrency slot the caller took SYNCHRONOUSLY at its
   * decision point; it is installed on the run entry and claimed here, still before the first `await`,
   * so the slot can never be double-granted. Everything after that runs under a guard that releases
   * the entry (and with it the slot) if setup throws.
   */
  private async dispatch(issue: NormalizedIssue, attempt: number, lease: SlotLease): Promise<void> {
    const entry = newRunningEntry(issue, attempt, this.now());
    entry.lease = lease;
    lease.claim();
    this.state.running.set(issue.id, entry);
    this.state.claimed.add(issue.id);
    this.state.retryAttempts.delete(issue.id);
    // A one-shot warm resume: either rehydrated at boot (restartResumes) or persisted on the ISSUE
    // itself (`resume` checkpoint — written when a task parks between turns OR blocks; consumed here
    // so a blocked→released ticket resumes the agent's session instead of cold-restarting). Only at
    // attempt 0; only once.
    const restartResume = attempt === 0 ? this.state.restartResumes.get(issue.id) : undefined;
    if (restartResume) this.state.restartResumes.delete(issue.id);
    const issueResume = attempt === 0 && !restartResume ? issue.resume : undefined;
    const warmResume = restartResume ?? issueResume?.sessionId;
    // attempt 0 == fresh poll dispatch (not a continuation/failure retry): reset the run of
    // consecutive continuations so the cap only counts uninterrupted continuation re-dispatches —
    // UNLESS this is a warm resume, which preserves the checkpointed count to honor the cap.
    if (attempt === 0 && !warmResume) this.state.continuations.delete(issue.id);
    if (issueResume !== undefined && issueResume.continuations > 0)
      this.state.continuations.set(issue.id, issueResume.continuations);
    // attempt 0 starts cold; re-dispatches (continuation / failure retry) resume the carried session.
    if (attempt === 0 && !warmResume) this.state.resumeSessions.delete(issue.id);
    // From here on we await: a throw before the worker is launched would strand the running entry
    // (and with it the global slot), so unwind it explicitly and re-raise.
    try {
      await this.pipeline.enroll(issue);
      if (attempt === 0) await this.markInProgressOnPickup(issue, entry);
      // Starting a run invalidates any prior persisted resume checkpoint; a later rememberResume
      // writes a fresh one if the task parks again with progress.
      await this.persistResume(issue.id, null);
      const resumeSessionId =
        warmResume ?? (attempt > 0 ? this.state.resumeSessions.get(issue.id) : undefined);

      const log = this.logger.child({ issue_id: issue.id, issue_identifier: issue.identifier });
      log.info({ attempt, ...(resumeSessionId ? { resuming: true } : {}) }, 'dispatching issue');

      const ctx = {
        issue,
        attempt: attempt === 0 ? null : attempt,
        signal: entry.abort.signal,
        emit: (ev: AgentEvent) => this.onAgentEvent(entry, ev),
        onSession: (sid: string) => {
          entry.sessionId = sid;
        },
        onWorktree: (p: string) => {
          entry.workspacePath = p;
        },
        onProcess: (info: { pid?: number; tmuxSession?: string }) => {
          if (info.pid !== undefined) entry.pid = info.pid;
          if (info.tmuxSession !== undefined) entry.tmuxSession = info.tmuxSession;
        },
        ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
      };
      // Seed the running entry's sessionId too, so the dashboard shows continuity immediately.
      if (resumeSessionId !== undefined) entry.sessionId = resumeSessionId;

      void runWorker(
        {
          tracker: this.tracker,
          workspaceManager: this.workspaceManager,
          promptBuilder: this.promptBuilder,
          backend: this.backend,
          config: this.config,
          ...(this.mcpConfig !== undefined ? { mcpConfig: this.mcpConfig } : {}),
        },
        ctx,
      ).then(
        (outcome) => this.enqueue(() => this.onWorkerExit(issue.id, outcome)),
        (err) =>
          this.enqueue(() => this.onWorkerExit(issue.id, { kind: 'failed', error: String(err) })),
      );
    } catch (e) {
      this.releaseRun(issue.id);
      throw e;
    }
  }

  private onAgentEvent(entry: RunningEntry, ev: AgentEvent): void {
    entry.lastEvent = ev.type;
    entry.lastEventAt = this.now();
    entry.eventBuffer.push(ev);
    if (entry.eventBuffer.length > EVENT_BUFFER_CAP) entry.eventBuffer.shift();
    if (ev.type === 'turn_completed') entry.turnCount += 1;
    if (ev.type === 'usage') {
      const delta = integrateUsage(entry.tokens, ev);
      this.state.totals.inputTokens += delta.inputTokens;
      this.state.totals.outputTokens += delta.outputTokens;
      this.state.totals.totalTokens += delta.totalTokens;
      this.state.totals.cacheReadTokens += delta.cacheReadTokens;
      this.state.totals.cacheCreationTokens += delta.cacheCreationTokens;
      this.state.totals.costUsd += delta.costUsd;
      if (ev.rateLimits !== undefined) this.state.rateLimits = ev.rateLimits;
    }
    // Each backend run() reports PER-QUERY absolutes; a `result` closes a turn, so reset the
    // baselines or the next turn in this same entry would be diffed against them (undercount).
    if (ev.type === 'result') resetTurnBaseline(entry.tokens);
    // In-flight tool tracking for the stall watchdog (a long silent tool is not a stall).
    if (ev.type === 'tool_use' && ev.toolUseId) entry.pendingTools.add(ev.toolUseId);
    else if (ev.type === 'tool_result' && ev.toolUseId) entry.pendingTools.delete(ev.toolUseId);
    else if (ev.type === 'result') entry.pendingTools.clear();
    const subs = this.logSubscribers.get(entry.issue.id);
    if (subs) for (const cb of subs) cb(ev);
  }

  // ---- worker exit ----

  private async onWorkerExit(issueId: string, outcome: WorkerOutcome): Promise<void> {
    // Removes the entry AND returns its concurrency slot to the pool (which wakes the other projects).
    const entry = this.releaseRun(issueId);
    if (!entry) return;
    this.state.totals.secondsRunning += (this.now() - entry.startedAt) / 1000;
    // A slot freed: re-cycle now (no-op during shutdown) so queued plans drain with priority and the
    // next impl dispatches immediately instead of waiting for the poll interval.
    this.scheduleTick(0);
    const log = this.logger.child({ issue_id: issueId, issue_identifier: entry.identifier });

    // Persist this run's accumulated tokens/cost onto the task (best-effort) so the count survives
    // worker exit + restart and shows on completed tickets. Done for every disposition.
    await this.persistUsage(entry, log);

    // During shutdown, do not schedule further retries/blocks — just release.
    if (this.stopping) {
      this.stopIntents.delete(issueId);
      this.state.claimed.delete(issueId);
      this.state.resumeSessions.delete(issueId);
      return;
    }

    const intent = this.stopIntents.get(issueId);
    if (intent) {
      this.stopIntents.delete(issueId);
      if (intent === 'terminal') {
        this.state.claimed.delete(issueId);
        this.state.continuations.delete(issueId);
        this.state.resumeSessions.delete(issueId);
        await this.finalizeTerminal(entry.issue);
        log.info({}, 'stopped: terminal state; workspace finalized');
      } else if (intent === 'nonactive') {
        this.state.claimed.delete(issueId);
        this.state.continuations.delete(issueId);
        this.state.resumeSessions.delete(issueId);
        log.info({}, 'stopped: non-active state');
      } else if (intent === 'manual') {
        // Operator terminate: release claim, keep the workspace, no retry. The
        // `paused` set (added by terminate) holds it back from re-dispatch.
        this.state.claimed.delete(issueId);
        this.state.continuations.delete(issueId);
        this.state.resumeSessions.delete(issueId);
        log.info({}, 'stopped: operator terminated; held from re-dispatch');
      } else {
        // Stall = idle timeout: retryable, bounded by the cap. Carry the session so the retry
        // resumes the agent's work rather than restarting cold (idle is a transient interruption).
        if (this.sideEffectSeen(entry)) await this.rememberResume(entry);
        await this.failOrBlock(entry.issue, entry.retryAttempt + 1, {
          error: 'stall',
          category: 'idle_timeout',
          retryable: true,
        });
      }
      return;
    }

    switch (outcome.kind) {
      case 'aborted':
        this.state.claimed.delete(issueId);
        this.state.resumeSessions.delete(issueId);
        return;
      case 'blocked':
        // Persist a warm-resume checkpoint BEFORE parking: when the operator answers the blocker
        // and releases the ticket, the next dispatch resumes the agent's session (full working
        // context) instead of restarting cold and re-deriving everything.
        await this.rememberResume(entry);
        this.state.resumeSessions.delete(issueId);
        this.state.blocked.set(issueId, {
          issue: entry.issue,
          identifier: entry.identifier,
          reason: outcome.reason,
          blockedAt: this.now(),
        });
        await this.markHeld(issueId, 'blocked', outcome.reason);
        log.warn({ reason: outcome.reason }, 'issue blocked on operator input');
        return;
      case 'completed': {
        switch (outcome.disposition) {
          case 'terminal':
            this.state.completed.add(issueId);
            this.state.claimed.delete(issueId);
            this.state.continuations.delete(issueId);
            this.state.resumeSessions.delete(issueId);
            await this.finalizeTerminal(entry.issue);
            log.info({}, 'turn completed; issue terminal, workspace finalized');
            return;
          case 'nonactive':
            this.state.claimed.delete(issueId);
            this.state.continuations.delete(issueId);
            this.state.resumeSessions.delete(issueId);
            log.info({}, 'turn completed; issue left active, released');
            return;
          case 'exhausted': {
            const continuations = (this.state.continuations.get(issueId) ?? 0) + 1;
            const cap = this.config.agent.max_continuations;
            if (cap > 0 && continuations >= cap) {
              // Keep a warm-resume checkpoint so an operator release resumes the session.
              await this.rememberResume(entry);
              this.state.continuations.delete(issueId);
              this.state.resumeSessions.delete(issueId);
              const reason = 'continuation cap reached without terminal state';
              this.state.blocked.set(issueId, {
                issue: entry.issue,
                identifier: entry.identifier,
                reason,
                blockedAt: this.now(),
              });
              await this.markHeld(issueId, 'blocked', reason);
              log.warn(
                { continuations, cap },
                'continuation cap reached; blocking issue for operator input',
              );
              return;
            }
            this.state.continuations.set(issueId, continuations);
            this.state.completed.add(issueId);
            // The turn succeeded with work done → resume its session on the continuation re-dispatch
            // so the agent keeps its file/tool memory instead of re-deriving from the prompt.
            await this.rememberResume(entry);
            this.scheduleRetry(entry.issue, 1, 'continuation');
            log.info({ continuations }, 'turn completed; continuation re-check scheduled');
            return;
          }
        }
        return;
      }
      case 'failed': {
        // Resume-on-failure: carry the session forward only when the failure is transient AND the
        // run did real work (a tool ran). Otherwise restart cold. failOrBlock clears it if it blocks.
        const resumable = outcome.retryable !== false && this.sideEffectSeen(entry);
        if (resumable) await this.rememberResume(entry);
        else this.state.resumeSessions.delete(issueId);
        if (outcome.retryAt !== undefined) {
          this.waitForUsageReset(outcome.retryAt);
          // Same attempt number: the ticket did nothing wrong.
          this.scheduleRetry(
            entry.issue,
            Math.max(entry.retryAttempt, 1),
            'failure',
            outcome.error,
            Math.max(this.usageLimitedUntil - this.now(), 0),
          );
          return;
        }
        await this.failOrBlock(entry.issue, entry.retryAttempt + 1, {
          error: outcome.error,
          ...(outcome.category !== undefined ? { category: outcome.category } : {}),
          ...(outcome.retryable !== undefined ? { retryable: outcome.retryable } : {}),
        });
        return;
      }
    }
  }

  /** Persist the entry's agent session id so the next re-dispatch resumes it (no-op if unset). */
  private async rememberResume(entry: RunningEntry): Promise<void> {
    if (!entry.sessionId) return;
    this.state.resumeSessions.set(entry.issue.id, entry.sessionId);
    // Persist a warm-resume checkpoint so a restart while the task is parked between turns resumes
    // the agent's session (and honors the continuation cap) instead of cold-restarting. Cleared at
    // the next dispatch / terminal.
    await this.persistResume(entry.issue.id, {
      sessionId: entry.sessionId,
      continuations: this.state.continuations.get(entry.issue.id) ?? 0,
    });
  }

  /** Persist (or clear, with null) an issue's warm-resume checkpoint. Best-effort. */
  private async persistResume(issueId: string, resume: ResumeCheckpoint | null): Promise<void> {
    if (!supportsIssueWriter(this.tracker)) return;
    try {
      await this.tracker.updateIssue(issueId, { resume });
    } catch (e) {
      this.logger.warn(
        { issue_id: issueId, error: String(e) },
        'failed to persist resume checkpoint',
      );
    }
  }

  /** Whether the run did observable work this attempt (a tool ran) — gates resume-on-failure. */
  private sideEffectSeen(entry: RunningEntry): boolean {
    return entry.eventBuffer.some((e) => e.type === 'tool_use' || e.type === 'tool_result');
  }

  /**
   * Decide what to do with a failed attempt: schedule a (jittered) retry, or — when the failure
   * is non-retryable (permanent category) or the failure-retry cap is exhausted — move the issue
   * to `blocked` for operator attention instead of retrying forever. Mirrors open-design's
   * `retryable`/`user_action` gate. `retryable === false` ⇒ permanent; `cap === 0` ⇒ unlimited.
   */
  /**
   * Persist a durable dispatch-hold on the issue (best-effort). The in-memory `paused`/`blocked`
   * maps are lost on restart; this marker survives so the poll never auto-re-dispatches a ticket the
   * operator deliberately held or the orchestrator blocked. Idempotent overwrite.
   */
  private async markHeld(issueId: string, kind: Hold['kind'], reason: string): Promise<void> {
    if (!supportsIssueWriter(this.tracker)) return;
    const held: Hold = { kind, reason, at: new Date(this.now()).toISOString() };
    try {
      await this.tracker.updateIssue(issueId, { held });
    } catch (e) {
      this.logger.warn({ issue_id: issueId, error: String(e) }, 'failed to persist hold marker');
    }
  }

  /** Clear a persisted dispatch-hold (best-effort). Safe to call when none is set. */
  private async clearHeld(issueId: string): Promise<void> {
    if (!supportsIssueWriter(this.tracker)) return;
    try {
      await this.tracker.updateIssue(issueId, { held: null });
    } catch (e) {
      this.logger.warn({ issue_id: issueId, error: String(e) }, 'failed to clear hold marker');
    }
  }

  /** Hold a ticket for the operator: in memory for the dashboard, on the ticket for restarts. */
  private async block(issue: NormalizedIssue, reason: string): Promise<void> {
    this.state.claimed.add(issue.id);
    this.state.blocked.set(issue.id, {
      issue,
      identifier: issue.identifier,
      reason,
      blockedAt: this.now(),
    });
    await this.markHeld(issue.id, 'blocked', reason);
  }

  private async failOrBlock(
    issue: NormalizedIssue,
    nextAttempt: number,
    opts: { error: string; category?: ErrorCategory; retryable?: boolean },
  ): Promise<void> {
    const log = this.logger.child({ issue_id: issue.id, issue_identifier: issue.identifier });
    const cap = this.config.agent.max_failure_retries;
    const permanent = opts.retryable === false;
    const capExceeded = cap > 0 && nextAttempt > cap;
    if (permanent || capExceeded) {
      const reason = permanent
        ? `non-retryable failure${opts.category ? ` (${opts.category})` : ''}: ${opts.error}`
        : `failed after ${cap} retr${cap === 1 ? 'y' : 'ies'}: ${opts.error}`;
      const existing = this.state.retryAttempts.get(issue.id);
      if (existing) clearTimeout(existing.timer);
      this.state.retryAttempts.delete(issue.id);
      // Keep a warm-resume checkpoint (when a session was carried) so an operator release
      // resumes the agent's context instead of restarting cold.
      const carriedSession = this.state.resumeSessions.get(issue.id);
      if (carriedSession !== undefined) {
        await this.persistResume(issue.id, {
          sessionId: carriedSession,
          continuations: this.state.continuations.get(issue.id) ?? 0,
        });
      }
      this.state.continuations.delete(issue.id);
      this.state.resumeSessions.delete(issue.id);
      this.state.blocked.set(issue.id, {
        issue,
        identifier: issue.identifier,
        reason,
        blockedAt: this.now(),
      });
      await this.markHeld(issue.id, 'blocked', reason);
      log.warn(
        { ...(opts.category ? { category: opts.category } : {}), attempt: nextAttempt, cap },
        permanent
          ? 'non-retryable failure; blocking for operator input'
          : 'retry cap reached; blocking for operator input',
      );
      return;
    }
    this.scheduleRetry(issue, nextAttempt, 'failure', opts.error);
    log.warn(
      {
        error: opts.error,
        ...(opts.category ? { category: opts.category } : {}),
        attempt: nextAttempt,
      },
      'attempt failed; scheduled retry',
    );
  }

  // ---- retries ----

  /** Close dispatch until the usage window resets (plus a minute, as the reset is not exact). */
  private waitForUsageReset(retryAt: number): void {
    const until = Math.min(retryAt + USAGE_RESET_MARGIN_MS, this.now() + MAX_USAGE_WAIT_MS);
    if (until <= this.usageLimitedUntil) return;
    this.usageLimitedUntil = until;
    this.logger.warn(
      { until: new Date(until).toISOString() },
      'Claude usage limit reached; dispatch paused until it resets',
    );
  }

  private scheduleRetry(
    issue: NormalizedIssue,
    attempt: number,
    delayType: 'continuation' | 'failure',
    error?: string,
    delayMs?: number,
  ): void {
    const existing = this.state.retryAttempts.get(issue.id);
    if (existing) clearTimeout(existing.timer);
    const delay = delayMs ?? retryDelay(attempt, delayType, this.config.agent.max_retry_backoff_ms);
    const timer = setTimeout(() => {
      void this.enqueue(() => this.onRetryTimer(issue.id));
    }, delay);
    this.state.retryAttempts.set(issue.id, {
      issue,
      identifier: issue.identifier,
      attempt,
      dueAtMs: this.now() + delay,
      timer,
      delayType,
      ...(error !== undefined ? { error } : {}),
    });
  }

  private async onRetryTimer(issueId: string): Promise<void> {
    const r = this.state.retryAttempts.get(issueId);
    if (!r) return;
    this.state.retryAttempts.delete(issueId);
    const active = new Set(this.config.tracker.active_states);

    let candidates: NormalizedIssue[];
    try {
      candidates = await this.tracker.fetchCandidateIssues();
    } catch {
      this.scheduleRetry(r.issue, r.attempt, 'failure', 'candidate refetch failed');
      return;
    }

    const fresh = candidates.find((c) => c.id === issueId);
    if (!fresh || !active.has(fresh.state)) {
      this.state.claimed.delete(issueId);
      this.state.continuations.delete(issueId);
      return;
    }
    if (this.usageLimitedUntil > this.now()) {
      const wait = this.usageLimitedUntil - this.now();
      this.scheduleRetry(fresh, r.attempt, 'failure', 'waiting for the usage limit to reset', wait);
      return;
    }
    if (!this.factory.mayDispatch(fresh)) {
      // Paused or cancelled with its run: let go of it, so the poll picks it up once that changes.
      this.state.claimed.delete(issueId);
      this.state.continuations.delete(issueId);
      return;
    }
    // Take the slot synchronously (the fetch above already yielded) — same admission path as cycle().
    const lease = this.tryAcquireImplSlot();
    if (lease) {
      await this.dispatch(fresh, r.attempt, lease);
      return;
    }
    this.scheduleRetry(fresh, r.attempt, 'failure', 'no available orchestrator slots');
  }

  // ---- reconciliation ----

  private async reconcile(): Promise<void> {
    this.reconcileStalls();
    await this.reconcileRunningStates();
    await this.reconcileBlocked();
  }

  private reconcileStalls(): void {
    const stallMs = this.config.agent.stall_timeout_ms;
    if (stallMs <= 0) return;
    const now = this.now();
    for (const [id, entry] of this.state.running) {
      if (this.stopIntents.has(id)) continue;
      // An in-flight tool (build/tests) is silent but not stalled — the backend's idle/turn
      // timers own that run; killing it here would just re-pay the whole run on retry.
      if (entry.pendingTools.size > 0) continue;
      const last = entry.lastEventAt ?? entry.startedAt;
      // Pre-first-event setup (worktree clone / before_run of a big repo) gets a generous
      // allowance — the backend's own watchdogs aren't armed yet, but a fresh clone can
      // legitimately exceed the steady-state stall window.
      const limit = entry.lastEventAt === null ? stallMs * SETUP_STALL_MULTIPLIER : stallMs;
      if (now - last > limit) {
        this.stopIntents.set(id, 'stall');
        entry.abort.abort();
      }
    }
  }

  private async reconcileRunningStates(): Promise<void> {
    const ids = [...this.state.running.keys()];
    if (ids.length === 0) return;
    const terminal = new Set(this.config.tracker.terminal_states);
    const active = new Set(this.config.tracker.active_states);

    let refs;
    try {
      refs = await this.tracker.fetchIssueStatesByIds(ids);
    } catch (e) {
      this.logger.warn({ error: String(e) }, 'reconcile state refresh failed; keeping workers');
      return;
    }
    const byId = new Map(refs.map((r) => [r.id, r]));
    for (const [id, entry] of this.state.running) {
      if (this.stopIntents.has(id)) continue;
      const ref = byId.get(id);
      if (!ref) {
        this.stopIntents.set(id, 'nonactive');
        entry.abort.abort();
      } else if (terminal.has(ref.state)) {
        this.stopIntents.set(id, 'terminal');
        entry.abort.abort();
      } else if (active.has(ref.state)) {
        entry.issue.state = ref.state;
        delete entry.parkedAt;
      } else if (
        ref.state === this.config.tracker.review_state &&
        this.now() - (entry.parkedAt ??= this.now()) < PARKED_GRACE_MS
      ) {
        // The agent has just parked its own ticket and is saying goodbye. Killing it now would lose
        // the run's cost, which Claude Code reports only at the very end.
        continue;
      } else {
        this.stopIntents.set(id, 'nonactive');
        entry.abort.abort();
      }
    }
  }

  private async reconcileBlocked(): Promise<void> {
    const ids = [...this.state.blocked.keys()];
    if (ids.length === 0) return;
    const terminal = new Set(this.config.tracker.terminal_states);
    const active = new Set(this.config.tracker.active_states);

    let refs;
    try {
      refs = await this.tracker.fetchIssueStatesByIds(ids);
    } catch {
      return;
    }
    const byId = new Map(refs.map((r) => [r.id, r]));
    for (const [id, entry] of this.state.blocked) {
      const ref = byId.get(id);
      if (!ref || (!active.has(ref.state) && !terminal.has(ref.state)) || terminal.has(ref.state)) {
        this.state.blocked.delete(id);
        this.state.claimed.delete(id);
        if (ref && terminal.has(ref.state)) await this.finalizeTerminal(entry.issue, ref.state);
        // The issue left its active/blocked state (deleted, moved, or finalized) — drop the hold.
        else await this.clearHeld(id);
      }
    }
  }

  // ---- terminal integration (merge-on-accept) ----

  /**
   * Integrate + clean up an issue that reached a terminal state. Completed-type terminals (Done/
   * Closed) merge the issue's work into the base branch first so the next worktree builds on top;
   * cancel-type (Discard) just clean up. On a merge conflict the work is preserved (worktree + branch
   * kept) and surfaced via `mergeFailures` + a tracker comment. single_dir's integrate() is a no-op.
   */
  private async finalizeTerminal(
    issue: NormalizedIssue,
    terminalStateName?: string,
  ): Promise<void> {
    const log = this.logger.child({ issue_id: issue.id, issue_identifier: issue.identifier });
    // A terminal ticket is no longer a dispatch candidate — drop any stale hold / resume marker.
    if (issue.held !== undefined) await this.clearHeld(issue.id);
    if (issue.resume !== undefined) await this.persistResume(issue.id, null);
    await this.pipeline.drop(issue.id);
    let stateName = terminalStateName;
    if (stateName === undefined) {
      const refs = await this.tracker.fetchIssueStatesByIds([issue.id]).catch(() => []);
      stateName = refs.find((r) => r.id === issue.id)?.state;
    }
    if (stateName === undefined || !isCancelState(stateName)) {
      let res: { merged: boolean; conflict?: boolean; reason?: string };
      try {
        res = await this.workspaceManager.integrate(issue);
      } catch (e) {
        res = { merged: false, conflict: true, reason: String(e) };
      }
      if (res.conflict) {
        const reason = res.reason ?? 'merge conflict on accept';
        this.mergeFailures.set(issue.id, {
          issue,
          identifier: issue.identifier,
          reason,
          at: this.now(),
        });
        const tracker = this.tracker;
        if (supportsIssueWriter(tracker)) {
          await tracker
            .addComment(
              issue.id,
              `⚠️ Auto-merge on accept failed: ${reason}. The branch is preserved — merge it manually.`,
            )
            .catch(() => undefined);
        }
        log.warn({ reason }, 'auto-merge on accept failed; branch + worktree preserved');
        return; // keep the worktree + branch for manual resolution
      }
      this.mergeFailures.delete(issue.id);
      if (res.merged) log.info({}, 'merged issue branch into base on accept');
    }
    await this.workspaceManager.cleanup(issue).catch(() => undefined);
    const { mode, merge_on_accept } = this.config.workspace;
    const integrated = mode === 'single_dir' || merge_on_accept;
    if (integrated && stateName !== undefined && !isCancelState(stateName))
      await this.pipeline.merged(issue.id);
  }

  /**
   * Finalize an operator state change made directly via the dashboard (e.g. Accept moves a parked
   * review ticket to Done). Reconcile loops only see tracked issues, so a terminal move on an
   * untracked issue (not running/claimed/blocked) is integrated + cleaned up here. Tracked issues are
   * finalized by their normal exit/reconcile path, so skip them to avoid double-work.
   */
  async onExternalMove(issueId: string): Promise<void> {
    return this.enqueue(async () => {
      if (
        this.state.running.has(issueId) ||
        this.state.claimed.has(issueId) ||
        this.state.blocked.has(issueId)
      )
        return;
      const tracker = this.tracker;
      if (!supportsBoard(tracker)) return;
      const terminal = new Set(this.config.tracker.terminal_states);
      const issue = (await tracker.fetchAllIssues().catch(() => [])).find((i) => i.id === issueId);
      if (!issue || !terminal.has(issue.state)) return;
      await this.finalizeTerminal(issue, issue.state);
    });
  }

  // ---- observability ----

  snapshot() {
    return {
      generated_at: new Date(this.now()).toISOString(),
      counts: {
        running: this.state.running.size,
        claimed: this.state.claimed.size,
        blocked: this.state.blocked.size,
        retrying: this.state.retryAttempts.size,
        completed: this.state.completed.size,
        paused: this.paused.size,
      },
      paused: [...this.paused],
      running: [...this.state.running.values()].map((e) => ({
        issue_id: e.issue.id,
        issue_identifier: e.identifier,
        state: e.issue.state,
        session_id: e.sessionId,
        workspace_path: e.workspacePath,
        turn_count: e.turnCount,
        last_event: e.lastEvent,
        started_at: new Date(e.startedAt).toISOString(),
        tokens: {
          input_tokens: e.tokens.inputTokens,
          output_tokens: e.tokens.outputTokens,
          total_tokens: e.tokens.totalTokens,
          cache_read_tokens: e.tokens.cacheReadTokens,
          cache_creation_tokens: e.tokens.cacheCreationTokens,
          cost_usd: e.tokens.costUsd,
        },
      })),
      blocked: [...this.state.blocked.values()].map((b) => ({
        issue_id: b.issue.id,
        issue_identifier: b.identifier,
        reason: b.reason,
        blocked_at: new Date(b.blockedAt).toISOString(),
      })),
      retrying: [...this.state.retryAttempts.values()].map((r) => ({
        issue_id: r.issue.id,
        issue_identifier: r.identifier,
        attempt: r.attempt,
        delay_type: r.delayType,
        due_at: new Date(r.dueAtMs).toISOString(),
        error: r.error ?? null,
      })),
      merge_failures: [...this.mergeFailures.values()].map((m) => ({
        issue_id: m.issue.id,
        issue_identifier: m.identifier,
        reason: m.reason,
        at: new Date(m.at).toISOString(),
      })),
      codex_totals: {
        input_tokens: this.state.totals.inputTokens,
        output_tokens: this.state.totals.outputTokens,
        total_tokens: this.state.totals.totalTokens,
        cache_read_tokens: this.state.totals.cacheReadTokens,
        cache_creation_tokens: this.state.totals.cacheCreationTokens,
        cost_usd: this.state.totals.costUsd,
        seconds_running: this.state.totals.secondsRunning,
      },
      rate_limits: this.state.rateLimits,
      usage_limited_until:
        this.usageLimitedUntil > this.now() ? new Date(this.usageLimitedUntil).toISOString() : null,
    };
  }

  /** Look up a single issue across running/blocked/retry (dashboard detail). */
  findIssue(identifier: string) {
    const snap = this.snapshot();
    return (
      snap.running.find((r) => r.issue_identifier === identifier) ??
      snap.blocked.find((b) => b.issue_identifier === identifier) ??
      snap.retrying.find((r) => r.issue_identifier === identifier) ??
      null
    );
  }
}

export type OrchestratorSnapshot = ReturnType<Orchestrator['snapshot']>;

export interface SessionInfo {
  /** Addresses the session (log, stop): the ticket's id, or the stage key of a pipeline agent. */
  issue_id: string;
  /** The ticket it works on; null for a factory run's planner and auditor. */
  subject_issue_id: string | null;
  /** Which agent it is: `implementer`, a pipeline agent, or a step that runs a command. */
  role: string;
  issue_identifier: string;
  state: string;
  session_id: string | null;
  tmux_session: string | null;
  pid: number | null;
  /** Backend kind driving this session (e.g. claude-sdk, claude-cli, codex-cli). */
  backend: string;
  started_at: string;
  last_event: string | null;
  /** ISO timestamp of the most recent agent event (drives the stall watchdog). */
  last_event_at: string | null;
  /** Human label for the most recent meaningful action (e.g. "Edit: index.ts"). */
  last_action: string | null;
  turn_count: number;
  /** Consecutive continuation re-dispatches for this issue (0 on a fresh dispatch). */
  continuation_count: number;
  workspace_path: string | null;
  tokens: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    /** Prompt-cache read/write tokens (reported separately — not part of input/total). */
    cache_read_tokens: number;
    cache_creation_tokens: number;
    /** Equivalent API cost in USD accrued so far this run (from the SDK's total_cost_usd). */
    cost_usd: number;
  };
  /** The agent's own plan: its latest TodoWrite todo list (null until it writes one). */
  todos: TodoItem[] | null;
  /** Compact progress over `todos` (completed/total); null when the agent has no todos. */
  todo_progress: { done: number; total: number } | null;
}

/** One item from the agent's own TodoWrite plan, surfaced live on the dashboard. */
export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  /** Present-tense form Claude Code shows while the item is in progress (optional). */
  activeForm?: string;
}

/** Run-wide constants the dashboard renders (capacity gauge, caps, configured backend). */
export interface RuntimeInfo {
  backend: string;
  /** Git branch prefix (e.g. "symphony/"); branch = `${branch_prefix}${identifier}`. */
  branch_prefix: string;
  max_concurrent_agents: number;
  max_concurrent_plans: number;
  poll_interval_ms: number;
  max_turns: number;
  max_continuations: number;
  stall_timeout_ms: number;
  /** Workflow state classification (state names) so the dashboard can resolve review/rework/terminal
   *  targets and gate the review-actions UI without hardcoding state names. */
  active_states: string[];
  terminal_states: string[];
  review_state: string;
  /** Leftmost non-active lane (e.g. "Backlog"); used to derive the board's visible lane set. */
  backlog_state: string;
  /** State an issue moves to on pickup (e.g. "In Progress"); the rework action also targets it. */
  in_progress_state: string;
  /** Active workspace mode (`single_dir` | `worktree`) for the settings toggle + board hints. */
  workspace_mode: string;
}

function summarizeActionArg(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object') return undefined;
  const o = input as Record<string, unknown>;
  for (const k of ['file_path', 'path', 'notebook_path', 'command', 'pattern', 'url', 'query']) {
    const v = o[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return undefined;
}

/** Parse a TodoWrite tool input into normalized todo items (null if it isn't a todo payload). */
function parseTodos(input: unknown): TodoItem[] | null {
  if (input === null || typeof input !== 'object') return null;
  // `todos` arrives either as an array or as a JSON-encoded string (the CLI/deferred-tool path
  // stringifies tool args) — accept both.
  let raw = (input as { todos?: unknown }).todos;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(raw)) return null;
  const out: TodoItem[] = [];
  for (const t of raw) {
    if (t === null || typeof t !== 'object') continue;
    const o = t as Record<string, unknown>;
    if (typeof o.content !== 'string' || o.content.trim() === '') continue;
    const status =
      o.status === 'in_progress' || o.status === 'completed' ? o.status : ('pending' as const);
    out.push({
      content: o.content,
      status,
      ...(typeof o.activeForm === 'string' ? { activeForm: o.activeForm } : {}),
    });
  }
  return out.length > 0 ? out : null;
}

/**
 * The agent's current plan: the todos from the most recent TodoWrite tool_use in the buffer, or null.
 * Surfaced on the dashboard so the operator can watch the agent's self-managed plan progress.
 */
export function latestTodos(buffer: AgentEvent[]): TodoItem[] | null {
  for (let i = buffer.length - 1; i >= 0; i--) {
    const ev = buffer[i];
    if (ev === undefined || ev.type !== 'tool_use' || ev.toolName !== 'TodoWrite') continue;
    const todos = parseTodos(ev.input);
    if (todos) return todos;
  }
  return null;
}

/** Most recent meaningful action from a session's event buffer, for card/drawer signals. */
export function lastActionLabel(buffer: AgentEvent[]): string | null {
  for (let i = buffer.length - 1; i >= 0; i--) {
    const ev = buffer[i];
    if (ev === undefined) continue;
    if (ev.type === 'tool_use') {
      const arg = summarizeActionArg(ev.input);
      const label = arg !== undefined ? `${ev.toolName}: ${arg}` : ev.toolName;
      return label.length > 64 ? `${label.slice(0, 63)}…` : label;
    }
    if (ev.type === 'text_delta') {
      const t = ev.text.replace(/\s+/g, ' ').trim();
      if (t !== '') return t.length > 64 ? `${t.slice(0, 63)}…` : t;
    }
  }
  return null;
}
