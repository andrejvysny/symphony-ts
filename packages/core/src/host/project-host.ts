import type { AgentEvent } from '@symphony/agent-backends';
import type { Tracker } from '@symphony/tracker';
import { migrateOpenState } from '../config/migrate-open-state.js';
import type { SymphonyConfig } from '../config/resolve.js';
import { type Logger, noopLogger } from '../observability/logger.js';
import type { Totals } from '../orchestrator/state.js';
import type { ConfigMutator, WorkflowStore } from '../workflow/store.js';
import {
  setProjectOpen,
  summarizeProjects,
  sweepStaleSockets,
  type ProjectSummary,
} from './host-registry.js';
import { canonicalRepoPath, ProjectComposer } from './project-compose.js';
import { composeProjectConfig } from './project-config.js';
import {
  defaultProjectFactories,
  type ProjectBridge,
  type ProjectFactories,
  type ProjectScope,
} from './project-factories.js';
import { sanitizeProjectKey } from './project-paths.js';
import { ProjectRuntime } from './project-runtime.js';
import { createSlotBudget, type SlotBudget, type SlotPoolStats } from './slot-pool.js';

/** A host-level lifecycle failure with a stable, machine-readable code. */
export class ProjectHostError extends Error {
  constructor(
    readonly code:
      | 'not_registered'
      | 'repo_conflict'
      | 'key_conflict'
      | 'project_open'
      | 'project_not_open',
    message: string,
  ) {
    super(message);
    this.name = 'ProjectHostError';
  }
}

export type LifecycleEvent = {
  type: 'opened' | 'closed' | 'error';
  projectId: string;
  reason?: string;
};

export interface ProjectHostDeps {
  /** The host's WORKFLOW.md: the project registry + every global default. Owned by the caller. */
  globalStore: WorkflowStore;
  logger?: Logger;
  factories?: Partial<ProjectFactories>;
  now?: () => number;
}

/**
 * Supervises N concurrently-running projects in ONE process: each gets its own `Orchestrator`
 * (tracker, workspace, agent backend, bridge socket, log tree) while the host owns the registry,
 * the process-global concurrency budget, the shared WORKFLOW.md, and the open/close lifecycle.
 *
 * Every registry write goes through {@link persistGlobal} (serialized — `WorkflowStore.persist`
 * clones the raw front matter before mutating, so concurrent persists would lose writes).
 */
export class ProjectHost {
  private readonly globalStore: WorkflowStore;
  private readonly logger: Logger;
  private readonly factories: ProjectFactories;
  private readonly now: () => number;
  private readonly runtimes = new Map<string, ProjectRuntime>();
  private readonly composers = new Map<string, ProjectComposer>();
  /** Projects whose last open FAILED — surfaced by {@link list} as `status: 'error'`. */
  private readonly errors = new Map<string, string>();
  private readonly opening = new Map<string, Promise<ProjectRuntime>>();
  private readonly boardSubs = new Set<(projectId: string) => void>();
  private readonly boardDetach = new Map<string, () => void>();
  private readonly lifecycleSubs = new Set<(ev: LifecycleEvent) => void>();
  /** Capacities are set from the global config in {@link start}; identity stays stable for members. */
  private readonly budget: SlotBudget = createSlotBudget({ impl: 0, plan: 0 });
  private persistChain: Promise<unknown> = Promise.resolve();

  constructor(deps: ProjectHostDeps) {
    this.globalStore = deps.globalStore;
    this.logger = deps.logger ?? noopLogger;
    this.now = deps.now ?? (() => Date.now());
    this.factories = {
      ...defaultProjectFactories({
        logger: this.logger,
        liveTrackerConfig: (projectId) => this.runtimes.get(projectId)?.config().tracker,
      }),
      ...deps.factories,
    };
  }

  // ---- lifecycle ----

  /**
   * Load (defensively — the caller usually already did), run the one-time legacy-project migration,
   * size the shared pools, clear stale bridge sockets, then open every `open: true` project. One
   * project failing to open never blocks the others.
   */
  async start(opts?: { only?: readonly string[] }): Promise<void> {
    await this.ensureGlobalLoaded();
    const config = this.globalConfig();
    // Probe on a CLONE first so the (idempotent) migration only costs a file write when it changes
    // something; the real mutation re-runs inside the single serialized persist.
    const probe = migrateOpenState(this.globalStore.rawLayer().raw, { resolvedGlobal: config });
    if (probe.changed) {
      await this.persistGlobal((raw) => {
        migrateOpenState(raw, { resolvedGlobal: config });
      });
      for (const note of probe.notes) this.logger.info({}, `open-state migration: ${note}`);
    }
    this.resizePools();
    await sweepStaleSockets(this.globalConfig().tracker.data_root);
    const openIds =
      opts?.only ??
      this.globalConfig()
        .projects.filter((p) => p.open)
        .map((p) => p.project_id);
    await Promise.allSettled(openIds.map((id) => this.open(id)));
  }

  /**
   * Tear down every open project WITHOUT flipping its `open` flag — a process shutdown must leave
   * the registry saying "these were open" so the next boot restores them. Use {@link close} to
   * deliberately close a project.
   */
  async stop(opts?: { mode?: 'graceful' | 'abort'; timeoutMs?: number }): Promise<void> {
    const ids = [...this.runtimes.keys()];
    await Promise.allSettled(ids.map((id) => this.teardownRuntime(id, opts)));
  }

  // ---- queries ----

  globalConfig(): SymphonyConfig {
    return this.globalStore.snapshot().config;
  }

  get(projectId: string): ProjectRuntime | undefined {
    return this.runtimes.get(projectId);
  }

  isOpen(projectId: string): boolean {
    return this.runtimes.has(projectId);
  }

  openProjects(): ProjectRuntime[] {
    return [...this.runtimes.values()];
  }

  slots(): SlotBudget {
    return this.budget;
  }

  slotStats(): { impl: SlotPoolStats; plan: SlotPoolStats } {
    return { impl: this.budget.impl.stats(), plan: this.budget.plan.stats() };
  }

  list(): ProjectSummary[] {
    return summarizeProjects({
      entries: this.globalConfig().projects,
      runtimes: this.runtimes,
      errors: this.errors,
    });
  }

  /** Sum of every OPEN project's token/cost totals (the host-wide top bar). */
  aggregateTotals(): Totals {
    const totals: Totals = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
      secondsRunning: 0,
    };
    for (const runtime of this.runtimes.values()) {
      const t = runtime.orchestrator.snapshot().codex_totals;
      totals.inputTokens += t.input_tokens;
      totals.outputTokens += t.output_tokens;
      totals.totalTokens += t.total_tokens;
      totals.cacheReadTokens += t.cache_read_tokens;
      totals.cacheCreationTokens += t.cache_creation_tokens;
      totals.costUsd += t.cost_usd;
      totals.secondsRunning += t.seconds_running;
    }
    return totals;
  }

  // ---- subscriptions ----

  /** Board changes from EVERY open project, tagged with the project they came from. */
  subscribeBoard(cb: (projectId: string) => void): () => void {
    this.boardSubs.add(cb);
    return () => {
      this.boardSubs.delete(cb);
    };
  }

  /** Live agent events for one issue/run of one project. No-op unsubscribe when it isn't open. */
  subscribeLogs(projectId: string, id: string, cb: (ev: AgentEvent) => void): () => void {
    const runtime = this.runtimes.get(projectId);
    if (!runtime) return () => {};
    return runtime.orchestrator.subscribeLogs(id, cb);
  }

  subscribeLifecycle(cb: (ev: LifecycleEvent) => void): () => void {
    this.lifecycleSubs.add(cb);
    return () => {
      this.lifecycleSubs.delete(cb);
    };
  }

  // ---- open / close ----

  /** Open a registered project. Idempotent, including against a concurrent in-flight open. */
  async open(projectId: string): Promise<ProjectRuntime> {
    const existing = this.runtimes.get(projectId);
    if (existing) return existing;
    const inFlight = this.opening.get(projectId);
    if (inFlight) return inFlight;
    const run = this.doOpen(projectId).catch((e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      this.errors.set(projectId, message);
      this.logger.error({ project_id: projectId, error: message }, 'project open failed');
      this.emitLifecycle({ type: 'error', projectId, reason: message });
      throw e;
    });
    this.opening.set(projectId, run);
    try {
      return await run;
    } finally {
      this.opening.delete(projectId);
    }
  }

  /**
   * Close an open project. The registry flag is persisted FIRST so a crash mid-teardown still boots
   * into the operator's intent (closed) rather than re-opening a half-torn-down project.
   */
  async close(
    projectId: string,
    opts?: { mode?: 'graceful' | 'abort'; timeoutMs?: number },
  ): Promise<{ closed: boolean }> {
    if (!this.runtimes.has(projectId)) {
      this.errors.delete(projectId);
      return { closed: false };
    }
    try {
      await this.persistGlobal(setProjectOpen(projectId, false));
    } catch (e) {
      this.logger.warn(
        { project_id: projectId, error: String(e) },
        'could not persist open:false; closing anyway',
      );
    }
    await this.teardownRuntime(projectId, opts);
    return { closed: true };
  }

  /** Hard-cycle a project (abort in flight, then open again) — e.g. after a fatal error. */
  async reopen(projectId: string): Promise<ProjectRuntime> {
    await this.close(projectId, { mode: 'abort' });
    return this.open(projectId);
  }

  // ---- config ----

  /**
   * Re-read the global WORKFLOW.md and push it into every open project. The pools are resized here
   * (only the host may size a shared budget), and each runtime is marked dirty + poked so its own
   * `reload` hook recomposes on the next cycle — that hook is the ONLY path into a live config
   * change, and the only one that also rebuilds the prompt builder and the MCP tool executors.
   */
  async refreshAll(): Promise<void> {
    await this.globalStore.reloadNow();
    this.resizePools();
    for (const composer of this.composers.values()) composer.invalidate();
    await Promise.allSettled(
      [...this.runtimes.values()].map((r) => r.orchestrator.requestRefresh()),
    );
  }

  /**
   * Serialized write to the global WORKFLOW.md. `WorkflowStore.persist` clones the raw front matter
   * before applying the mutation, so two unserialized persists would silently drop one write.
   */
  async persistGlobal(mutate: ConfigMutator): Promise<void> {
    const run = this.persistChain.then(
      () => this.globalStore.persist(mutate),
      () => this.globalStore.persist(mutate),
    );
    // The chain must never stay rejected, or every later persist would inherit the failure.
    this.persistChain = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  // ---- internals ----

  private async doOpen(projectId: string): Promise<ProjectRuntime> {
    const entry = this.globalConfig().projects.find((p) => p.project_id === projectId);
    if (!entry)
      throw new ProjectHostError(
        'not_registered',
        `project "${projectId}" is not in the WORKFLOW.md registry`,
      );
    this.assertNoKeyConflict(projectId);

    // Preliminary compose (no project layer): resolves the repo path, which is where the project's
    // own WORKFLOW.md is looked up.
    const prelim = composeProjectConfig({
      projectId,
      entry,
      global: this.globalStore.rawLayer(),
    });
    let tracker: Tracker | undefined;
    const scopeFor = (config: SymphonyConfig): ProjectScope => ({
      projectId,
      entry,
      config,
      currentTracker: () => {
        if (!tracker) throw new Error(`project "${projectId}" has no tracker yet`);
        return tracker;
      },
    });

    const projectStore = this.factories.projectStore(scopeFor(prelim.config));
    if (projectStore) {
      await projectStore.load();
      projectStore.start();
    }
    const composer = new ProjectComposer(projectId, entry, this.globalStore, projectStore);
    const composed = composer.compose();
    if (composed.ignoredKeys.length > 0)
      this.logger.warn(
        { project_id: projectId, ignored: composed.ignoredKeys },
        'per-project WORKFLOW.md set host-owned keys; they were ignored',
      );
    this.assertNoRepoConflict(projectId, composed.config);

    const scope = scopeFor(composed.config);
    let bridge: ProjectBridge | undefined;
    try {
      tracker = this.factories.tracker(scope);
      const workspaceManager = this.factories.workspaceManager(scope);
      // Before ANY registration: a bad repo must leave the host exactly as it was.
      await workspaceManager.init();
      bridge = await this.factories.bridge(scope);
      const runtime = new ProjectRuntime({
        projectId,
        entry,
        config: composed.config,
        promptBody: composed.promptBody,
        tracker,
        backend: this.factories.backend(composed.config),
        workspaceManager,
        logger: this.logger.child({ project_id: projectId }),
        slots: this.budget,
        reload: () => composer.reload(),
        mcpConfig: this.factories.mcpConfig(scope),
        mcpConfigFactory: (config) => this.factories.mcpConfig(scopeFor(config)),
        projectStore,
        bridge,
        devServer: this.factories.devServer(scope),
        onFatal: (err) => this.emitLifecycle({ type: 'error', projectId, reason: String(err) }),
        now: this.now,
      });
      this.registerRuntime(projectId, composer, runtime);
      runtime.start();
      await this.persistGlobal(setProjectOpen(projectId, true)).catch((e: unknown) =>
        this.logger.warn(
          { project_id: projectId, error: String(e) },
          'project opened but open:true could not be persisted',
        ),
      );
      this.errors.delete(projectId);
      this.emitLifecycle({ type: 'opened', projectId });
      this.logger.info(
        { project_id: projectId, repo: composed.config.workspace.repo },
        'project opened',
      );
      return runtime;
    } catch (e) {
      // Unwind the resources built past the atomicity point (nothing is registered yet).
      await bridge?.close().catch(() => undefined);
      projectStore?.stop();
      throw e;
    }
  }

  private registerRuntime(
    projectId: string,
    composer: ProjectComposer,
    runtime: ProjectRuntime,
  ): void {
    this.composers.set(projectId, composer);
    this.runtimes.set(projectId, runtime);
    const member = runtime.orchestrator.slotMember();
    this.budget.impl.register(projectId, member);
    this.budget.plan.register(projectId, member);
    this.boardDetach.set(
      projectId,
      runtime.orchestrator.subscribeBoard(() => this.emitBoard(projectId)),
    );
  }

  /** Close + unregister a runtime WITHOUT touching the registry (shared by close/stop). */
  private async teardownRuntime(
    projectId: string,
    opts?: { mode?: 'graceful' | 'abort'; timeoutMs?: number },
  ): Promise<void> {
    const runtime = this.runtimes.get(projectId);
    if (!runtime) return;
    await runtime.close(opts);
    this.budget.impl.unregister(projectId);
    this.budget.plan.unregister(projectId);
    const leaked = this.budget.impl.inUseFor(projectId) + this.budget.plan.inUseFor(projectId);
    if (leaked > 0)
      this.logger.error(
        { project_id: projectId, leaked },
        'closed project still holds concurrency slots — a run entry was dropped without releasing',
      );
    this.runtimes.delete(projectId);
    this.composers.delete(projectId);
    this.boardDetach.get(projectId)?.();
    this.boardDetach.delete(projectId);
    this.emitLifecycle({ type: 'closed', projectId, ...(opts?.mode ? { reason: opts.mode } : {}) });
  }

  private assertNoKeyConflict(projectId: string): void {
    const key = sanitizeProjectKey(projectId);
    for (const openId of this.runtimes.keys()) {
      if (openId === projectId) continue;
      if (sanitizeProjectKey(openId) === key)
        throw new ProjectHostError(
          'key_conflict',
          `project "${projectId}" sanitizes to "${key}", which open project "${openId}" already ` +
            `uses for its workspace/log/socket paths`,
        );
    }
  }

  private assertNoRepoConflict(projectId: string, config: SymphonyConfig): void {
    if (config.workspace.mode !== 'single_dir' || config.workspace.repo === undefined) return;
    const canonical = canonicalRepoPath(config.workspace.repo);
    for (const [openId, runtime] of this.runtimes) {
      if (openId === projectId) continue;
      const other = runtime.config();
      if (other.workspace.mode !== 'single_dir' || other.workspace.repo === undefined) continue;
      if (canonicalRepoPath(other.workspace.repo) !== canonical) continue;
      throw new ProjectHostError(
        'repo_conflict',
        `project "${projectId}" runs single_dir in ${canonical}, which open project "${openId}" ` +
          `is already using — two agents would write the same working tree`,
      );
    }
  }

  private async ensureGlobalLoaded(): Promise<void> {
    try {
      this.globalStore.snapshot();
    } catch {
      await this.globalStore.load();
    }
    this.globalStore.start(); // idempotent
  }

  private resizePools(): void {
    const agent = this.globalConfig().agent;
    this.budget.impl.setCapacity(agent.max_concurrent_agents);
    this.budget.plan.setCapacity(agent.max_concurrent_plans);
  }

  private emitBoard(projectId: string): void {
    for (const cb of this.boardSubs) {
      try {
        cb(projectId);
      } catch {
        /* a dead subscriber must not break the others */
      }
    }
  }

  private emitLifecycle(ev: LifecycleEvent): void {
    for (const cb of this.lifecycleSubs) {
      try {
        cb(ev);
      } catch {
        /* a dead subscriber must not break the others */
      }
    }
  }
}
