import type { CodingAgentBackend, McpConfig } from '@symphony/agent-backends';
import type { Tracker } from '@symphony/tracker';
import type { SymphonyConfig } from '../config/resolve.js';
import type { ProjectEntry } from '../config/schema.js';
import type { DevServerManager } from '../dev-server/manager.js';
import type { Logger } from '../observability/logger.js';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { PromptBuilder } from '../prompt/builder.js';
import type { IWorkspaceManager } from '../workspace/manager.js';
import type { WorkflowStore } from '../workflow/store.js';
import type { SlotBudget } from './slot-pool.js';

/**
 * Lifecycle of ONE open project inside the host process.
 * `starting` → `running` ⇄ `draining` → `closed`; `error` parks a project whose poll loop threw
 * (in-flight runs keep going, polling stops) until the operator reopens it.
 */
export type ProjectStatus = 'starting' | 'running' | 'draining' | 'closed' | 'error';

/** Everything one open project owns. Built by `ProjectHost.open()`; this class only sequences it. */
export interface ProjectRuntimeDeps {
  projectId: string;
  entry: ProjectEntry;
  /** Composed (global ← project ← registry entry) + path-namespaced config. */
  config: SymphonyConfig;
  promptBody: string;
  tracker: Tracker;
  backend: CodingAgentBackend;
  workspaceManager: IWorkspaceManager;
  mcpConfig?: McpConfig | undefined;
  /** This project's own WORKFLOW.md store (hot-reloaded); absent when the project has no file. */
  projectStore?: WorkflowStore | undefined;
  /** The per-project tracker bridge endpoint (CLI backends only). */
  bridge?: { close(): Promise<void>; socketPath: string } | undefined;
  devServer?: DevServerManager | undefined;
  logger: Logger;
  /** The PROCESS-GLOBAL concurrency budget; the host owns pool registration. */
  slots: SlotBudget;
  /** Recompose-on-change closure (the host builds it): null ⇒ nothing changed since the last call. */
  reload: () => { config: SymphonyConfig; promptBody: string } | null;
  /** Rebuild the agent-facing MCP config when a hot reload changes the config. */
  mcpConfigFactory?: ((config: SymphonyConfig) => McpConfig | undefined) | undefined;
  /** Escaped poll/bootstrap rejection sink (the host emits its lifecycle `error` event from here). */
  onFatal?: ((err: unknown) => void) | undefined;
  now?: () => number;
}

/** Default budget for a graceful close before it escalates to an abort. */
const DEFAULT_CLOSE_TIMEOUT_MS = 30_000;

/**
 * One open project: its `Orchestrator` plus the process-level resources that must be released with
 * it (tracker bridge socket, dev server child, per-project workflow watcher). The host owns the
 * registry + the shared slot pools; this owns everything that is per-project.
 */
export class ProjectRuntime {
  readonly projectId: string;
  readonly orchestrator: Orchestrator;
  readonly startedAt: number;
  status: ProjectStatus = 'starting';
  lastError: string | null = null;

  private readonly deps: ProjectRuntimeDeps;
  private closing: Promise<void> | null = null;

  constructor(deps: ProjectRuntimeDeps) {
    this.deps = deps;
    this.projectId = deps.projectId;
    this.startedAt = (deps.now ?? Date.now)();
    this.orchestrator = new Orchestrator({
      tracker: deps.tracker,
      backend: deps.backend,
      workspaceManager: deps.workspaceManager,
      config: deps.config,
      logger: deps.logger,
      promptBuilder: new PromptBuilder(deps.promptBody, {
        review: deps.config.tracker.review_state,
        inProgress: deps.config.tracker.in_progress_state,
      }),
      reload: deps.reload,
      slots: deps.slots,
      projectId: deps.projectId,
      onFatal: (err) => this.onFatal(err),
      ...(deps.mcpConfig !== undefined ? { mcpConfig: deps.mcpConfig } : {}),
      ...(deps.mcpConfigFactory !== undefined ? { mcpConfigFactory: deps.mcpConfigFactory } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
  }

  entry(): ProjectEntry {
    return this.deps.entry;
  }

  /** The LIVE config (reflects hot reloads applied by the orchestrator's poll cycle). */
  config(): SymphonyConfig {
    return this.orchestrator.currentConfig();
  }

  tracker(): Tracker {
    return this.orchestrator.currentTracker();
  }

  devServer(): DevServerManager | undefined {
    return this.deps.devServer;
  }

  bridgeSocketPath(): string | null {
    return this.deps.bridge?.socketPath ?? null;
  }

  /** In-flight runs (implementation + read-only plan/order). */
  busy(): number {
    return this.orchestrator.busyCount();
  }

  start(): void {
    this.orchestrator.start();
    this.status = 'running';
  }

  /** Stop taking new work; in-flight runs finish. Reversible via {@link resume}. */
  drain(): void {
    this.orchestrator.pausePolling();
    this.status = 'draining';
  }

  resume(): void {
    this.orchestrator.resumePolling();
    this.status = 'running';
    this.lastError = null;
  }

  /** Park the project after a fatal poll/bootstrap error. In-flight runs are left alone. */
  markError(err: unknown): void {
    if (this.status === 'closed') return;
    this.status = 'error';
    this.lastError = err instanceof Error ? err.message : String(err);
    this.orchestrator.pausePolling();
    this.deps.logger.error({ error: String(err) }, 'project runtime parked after a fatal error');
  }

  /**
   * Tear the project down. `graceful` (default) drains, waits for in-flight runs to settle, then
   * releases resources; a timeout escalates to the abort path. `abort` stops immediately, writing a
   * warm-resume checkpoint for each running task so reopening the project continues its session.
   * Idempotent + concurrency-safe: repeat calls share the first close's promise.
   */
  async close(opts?: { mode?: 'graceful' | 'abort'; timeoutMs?: number }): Promise<void> {
    if (this.status === 'closed') return;
    if (this.closing) return this.closing;
    this.closing = this.doClose(
      opts?.mode ?? 'graceful',
      opts?.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS,
    );
    return this.closing;
  }

  private async doClose(mode: 'graceful' | 'abort', timeoutMs: number): Promise<void> {
    if (mode === 'graceful') {
      this.drain();
      if (await this.waitIdle(timeoutMs)) {
        await this.orchestrator.stop();
      } else {
        this.deps.logger.warn(
          { timeout_ms: timeoutMs, busy: this.busy() },
          'graceful close timed out; aborting in-flight runs',
        );
        await this.orchestrator.stop({ checkpoint: true });
      }
    } else {
      this.drain();
      await this.orchestrator.stop({ checkpoint: true });
    }
    await this.teardown();
  }

  /**
   * Resolve `true` once nothing is in flight. Event-driven: the orchestrator notifies board
   * subscribers after EVERY settled mutation (worker exits included), so no polling is needed —
   * `timeoutMs` is only the escape hatch for a run that never settles.
   */
  private waitIdle(timeoutMs: number): Promise<boolean> {
    if (this.busy() === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      // Neither the subscription nor the timer can fire synchronously, so `finish` is only ever
      // reachable after both cleanups are registered.
      const cleanup: Array<() => void> = [];
      const finish = (idle: boolean): void => {
        if (settled) return;
        settled = true;
        for (const release of cleanup) release();
        resolve(idle);
      };
      cleanup.push(
        this.orchestrator.subscribeBoard(() => {
          if (this.busy() === 0) finish(true);
        }),
      );
      const timer = setTimeout(() => finish(false), timeoutMs);
      cleanup.push(() => clearTimeout(timer));
      if (this.busy() === 0) finish(true); // raced to idle between the check and the subscribe
    });
  }

  /** Release the per-project process resources. Best-effort: one failure must not skip the rest. */
  private async teardown(): Promise<void> {
    const log = this.deps.logger;
    try {
      await this.deps.devServer?.stop();
    } catch (e) {
      log.warn({ error: String(e) }, 'dev server stop failed during project close');
    }
    try {
      await this.deps.bridge?.close();
    } catch (e) {
      log.warn({ error: String(e) }, 'tracker bridge close failed during project close');
    }
    try {
      this.deps.projectStore?.stop();
    } catch (e) {
      log.warn({ error: String(e) }, 'project workflow store stop failed during project close');
    }
    this.status = 'closed';
  }

  private onFatal(err: unknown): void {
    this.markError(err);
    this.deps.onFatal?.(err);
  }
}
