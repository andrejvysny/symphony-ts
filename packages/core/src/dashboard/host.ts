/**
 * The host half of the multi-project dashboard contract: everything that is NOT scoped to one open
 * project — the project registry, the open/close lifecycle, global settings, the shared slot budget,
 * per-account usage limits, and the single event bus the dashboard's SSE stream drains.
 *
 * `project(id)` hands out a {@link ProjectSource} for an OPEN project (cached per runtime instance,
 * so a reopen hands out a fresh one). Everything else here is host-wide.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { ClaudeUsageLimits } from '@symphony/agent-backends';
import { resolveAgentEnv } from '../config/agent-env.js';
import type { SymphonyConfig } from '../config/resolve.js';
import type { LifecycleEvent, ProjectHost } from '../host/project-host.js';
import { ProjectHostError } from '../host/project-host.js';
import type { ProjectRuntime } from '../host/project-runtime.js';
import type { WorkflowStore } from '../workflow/store.js';
import {
  createProject as createProjectOp,
  listProjects as listProjectsOp,
  projectRow,
  removeProject as removeProjectOp,
  updatePipeline as updatePipelineOp,
  updateProject as updateProjectOp,
  type ProjectOpsDeps,
} from './host-projects.js';
import { buildProjectSource, devServerContext, type ProjectSource } from './project-source.js';
import { settingsDTO, settingsMutator, uploadPath } from './shared.js';
import { UsageLimitsCache, type UsageLimitsFetcher } from './usage-limits.js';
import type {
  ActivityDTO,
  CreateProjectInput,
  DashboardEvent,
  HostCapabilities,
  MultiProjectDTO,
  ProjectsListDTO,
  SettingsDTO,
  SettingsPatch,
  UpdateProjectInput,
} from './types.js';

/** Per-project board-change debounce: leading edge, then at most one trailing emit per window. */
const BOARD_DEBOUNCE_MS = 200;

export interface DashboardHost {
  /** The per-project surface for an OPEN project; undefined when it isn't running. */
  project(projectId: string): ProjectSource | undefined;
  /** Registered, open, or scaffolded on disk — i.e. the id names a real project. */
  knows(projectId: string): boolean;
  capabilities(): HostCapabilities;
  activity(): ActivityDTO;
  listProjects(): Promise<ProjectsListDTO>;
  createProject(input: CreateProjectInput & { open?: boolean }): Promise<MultiProjectDTO>;
  updateProject(projectId: string, input: UpdateProjectInput): Promise<MultiProjectDTO>;
  /** Change an open project's pipeline settings (JSON merge patch); it applies at once. */
  updatePipeline(projectId: string, patch: Record<string, unknown>): Promise<void>;
  removeProject(projectId: string): Promise<{ removed: boolean }>;
  openProject(projectId: string): Promise<{ opened: boolean; code?: string; message?: string }>;
  closeProject(
    projectId: string,
    opts?: { mode?: 'graceful' | 'abort'; timeoutMs?: number },
  ): Promise<{ closed: boolean }>;
  getSettings(): SettingsDTO;
  updateSettings(patch: SettingsPatch): Promise<void>;
  /** Claude subscription limits for the top-bar gauge, cached per ACCOUNT (`CLAUDE_CONFIG_DIR`). */
  getUsageLimits(projectId?: string): Promise<ClaudeUsageLimits>;
  /** Start a project's configured dev server (host-level so it can emit `dev_server_changed`). */
  startDevServer(projectId: string): Promise<{ started: boolean; reason?: string }>;
  stopDevServer(projectId: string): Promise<{ stopped: boolean }>;
  /** Resolve an attachment URL (`/api/v1/uploads/<projectKey>/<rest>`) to a safe absolute path. */
  resolveUpload(projectKey: string, rest: string): string | null;
  /** Terminate every running session of every open project. */
  terminateAll(): Promise<{ terminated: number; per_project: Record<string, number> }>;
  subscribeEvents(cb: (ev: DashboardEvent) => void): () => void;
}

export interface DashboardHostOptions {
  /** Override the per-account usage-limit fetcher (defaults to the real `oauth/usage` call). */
  fetchUsageLimits?: UsageLimitsFetcher;
}

export function buildDashboardHost(
  projectHost: ProjectHost,
  store: WorkflowStore,
  opts: DashboardHostOptions = {},
): DashboardHost {
  const deps: ProjectOpsDeps = { projectHost, store };
  const sources = new WeakMap<ProjectRuntime, ProjectSource>();
  const usageLimits = new UsageLimitsCache(
    opts.fetchUsageLimits ? { fetch: opts.fetchUsageLimits } : {},
  );

  // ---- event bus ----

  const subscribers = new Set<(ev: DashboardEvent) => void>();
  const boardTimers = new Map<string, NodeJS.Timeout>();
  const boardPending = new Set<string>();
  let detachBoard: (() => void) | undefined;
  let detachLifecycle: (() => void) | undefined;

  function emit(ev: DashboardEvent): void {
    for (const cb of subscribers) {
      try {
        cb(ev);
      } catch {
        /* a dead subscriber must not break the others */
      }
    }
  }

  function emitBoard(projectId: string): void {
    const snap = projectHost.get(projectId)?.orchestrator.snapshot();
    emit({
      type: 'board_changed',
      project_id: projectId,
      counts: {
        running: snap?.counts.running ?? 0,
        blocked: snap?.counts.blocked ?? 0,
        retrying: snap?.counts.retrying ?? 0,
        paused: snap?.counts.paused ?? 0,
        merge_failures: snap?.merge_failures.length ?? 0,
      },
    });
  }

  function armBoardTimer(projectId: string): void {
    const timer = setTimeout(() => {
      boardTimers.delete(projectId);
      if (!boardPending.delete(projectId)) return;
      emitBoard(projectId);
      armBoardTimer(projectId); // keep the window closed while the burst continues
    }, BOARD_DEBOUNCE_MS);
    timer.unref?.();
    boardTimers.set(projectId, timer);
  }

  /**
   * `Orchestrator` notifies board subscribers after EVERY settled mutation; N projects × a refetch
   * per event would melt the dashboard. The leading edge is emitted immediately (the UI feels
   * instant), then at most one trailing emit per window per project for as long as the burst lasts.
   */
  function onBoardTick(projectId: string): void {
    if (boardTimers.has(projectId)) {
      boardPending.add(projectId);
      return;
    }
    emitBoard(projectId);
    armBoardTimer(projectId);
  }

  function onLifecycle(ev: LifecycleEvent): void {
    const type =
      ev.type === 'opened'
        ? 'project_opened'
        : ev.type === 'closed'
          ? 'project_closed'
          : 'project_error';
    emit({
      type,
      project_id: ev.projectId,
      ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
    });
  }

  function attach(): void {
    if (detachBoard) return;
    detachBoard = projectHost.subscribeBoard(onBoardTick);
    detachLifecycle = projectHost.subscribeLifecycle(onLifecycle);
  }

  /** Nobody is listening: drop the upstream subscriptions AND every pending debounce timer. */
  function detach(): void {
    detachBoard?.();
    detachLifecycle?.();
    detachBoard = undefined;
    detachLifecycle = undefined;
    for (const timer of boardTimers.values()) clearTimeout(timer);
    boardTimers.clear();
    boardPending.clear();
  }

  // ---- helpers ----

  function globalConfig(): SymphonyConfig {
    return store.snapshot().config;
  }

  /** One source per RUNTIME instance — a reopen produces a new runtime, hence a new source. */
  function sourceFor(runtime: ProjectRuntime): ProjectSource {
    let source = sources.get(runtime);
    if (!source) {
      source = buildProjectSource(runtime);
      sources.set(runtime, source);
    }
    return source;
  }

  function projectSource(projectId: string): ProjectSource | undefined {
    const runtime = projectHost.get(projectId);
    return runtime ? sourceFor(runtime) : undefined;
  }

  function knowsProject(projectId: string): boolean {
    if (projectHost.isOpen(projectId)) return true;
    const config = globalConfig();
    if (config.projects.some((p) => p.project_id === projectId)) return true;
    const t = config.tracker;
    if (t.kind !== 'file' || !t.data_root) return false;
    if (projectId.includes('/') || projectId.includes('\\') || projectId.includes('..'))
      return false;
    return existsSync(path.join(t.data_root, 'projects', projectId));
  }

  /**
   * The resolved `CLAUDE_CONFIG_DIR` (the Claude ACCOUNT) for a project, or the global default when
   * no project is given. An open project answers from its own composed config; a closed one is
   * resolved through the same `resolveAgentEnv` layering against the global registry.
   */
  function accountDir(projectId?: string): string | undefined {
    const runtime = projectId !== undefined ? projectHost.get(projectId) : undefined;
    if (runtime) return resolveAgentEnv(runtime.config())['CLAUDE_CONFIG_DIR'];
    const config = globalConfig();
    const tracker = { ...config.tracker };
    if (projectId === undefined) delete tracker.project_id;
    else tracker.project_id = projectId;
    return resolveAgentEnv({ ...config, tracker })['CLAUDE_CONFIG_DIR'];
  }

  return {
    project: projectSource,
    knows: knowsProject,

    capabilities(): HostCapabilities {
      const config = globalConfig();
      return {
        projects: config.tracker.kind === 'file' && !!config.tracker.data_root,
        settings: true,
        // The gauge only renders for a Claude backend with the (opt-in) flag on; the component
        // itself handles `available:false` (API-key mode / no token), so this stays a cheap gate.
        usage_limits: config.agent.usage_limits && config.agent.backend.startsWith('claude'),
        multi_project: true,
      };
    },

    activity(): ActivityDTO {
      const stats = projectHost.slotStats();
      const projects = projectHost.openProjects().map((runtime) => sourceFor(runtime).activity());
      return {
        global: {
          running: projects.reduce((n, p) => n + p.running, 0),
          slots_free: Math.max(stats.impl.capacity - stats.impl.inUse, 0),
          max_concurrent_agents: stats.impl.capacity,
          blocked: projects.reduce((n, p) => n + p.blocked, 0),
          open_projects: projects.length,
        },
        projects,
      };
    },

    // ---- project registry ----

    listProjects: () => listProjectsOp(deps),

    async createProject(input: CreateProjectInput & { open?: boolean }): Promise<MultiProjectDTO> {
      const row = await createProjectOp(deps, input);
      emit({ type: 'project_created', project_id: row.project_id });
      if (!input.open) return row;
      // `open` emits its own lifecycle event; a failed open surfaces as `project_error` rather than
      // a throw, so a created-but-unopenable project still shows up in the list.
      await projectHost.open(row.project_id).catch(() => undefined);
      return projectRow(deps, row.project_id);
    },

    async updateProject(projectId: string, input: UpdateProjectInput): Promise<MultiProjectDTO> {
      const row = await updateProjectOp(deps, projectId, input);
      emit({ type: 'project_updated', project_id: projectId });
      return row;
    },

    async updatePipeline(projectId: string, patch: Record<string, unknown>): Promise<void> {
      await updatePipelineOp(deps, projectId, patch);
      emit({ type: 'project_updated', project_id: projectId });
    },

    async removeProject(projectId: string): Promise<{ removed: boolean }> {
      const res = await removeProjectOp(deps, projectId);
      emit({ type: 'project_removed', project_id: projectId });
      return res;
    },

    async openProject(
      projectId: string,
    ): Promise<{ opened: boolean; code?: string; message?: string }> {
      try {
        await projectHost.open(projectId);
        return { opened: true };
      } catch (e) {
        return {
          opened: false,
          code: e instanceof ProjectHostError ? e.code : 'open_failed',
          message: e instanceof Error ? e.message : String(e),
        };
      }
    },

    closeProject: (projectId, closeOpts) => projectHost.close(projectId, closeOpts),

    // ---- settings ----

    getSettings: () => settingsDTO(globalConfig()),

    async updateSettings(patch: SettingsPatch): Promise<void> {
      await projectHost.persistGlobal(settingsMutator(patch));
      // Resizes the shared pools and recomposes every open project's config.
      await projectHost.refreshAll();
      emit({ type: 'settings_changed' });
    },

    getUsageLimits(projectId?: string): Promise<ClaudeUsageLimits> {
      const runtime = projectId !== undefined ? projectHost.get(projectId) : undefined;
      const config = runtime?.config() ?? globalConfig();
      if (!config.agent.usage_limits)
        return Promise.resolve({ available: false, reason: 'disabled' });
      if (!config.agent.backend.startsWith('claude'))
        return Promise.resolve({ available: false, reason: 'backend' });
      return usageLimits.get(accountDir(projectId));
    },

    // ---- dev server (host-level so every mutation reaches the event bus) ----

    async startDevServer(projectId: string): Promise<{ started: boolean; reason?: string }> {
      const runtime = projectHost.get(projectId);
      if (!runtime) return { started: false, reason: 'project_not_open' };
      const dev = runtime.devServer();
      if (!dev) return { started: false, reason: 'unavailable' };
      const ctx = devServerContext(runtime);
      if (!ctx) return { started: false, reason: 'not_configured' };
      const res = dev.start(ctx, { cwd: ctx.cwd, env: ctx.env });
      if (res.started) emit({ type: 'dev_server_changed', project_id: projectId, running: true });
      return res;
    },

    async stopDevServer(projectId: string): Promise<{ stopped: boolean }> {
      const dev = projectHost.get(projectId)?.devServer();
      if (!dev) return { stopped: false };
      const res = await dev.stop();
      if (res.stopped) emit({ type: 'dev_server_changed', project_id: projectId, running: false });
      return res;
    },

    // ---- misc ----

    resolveUpload(projectKey: string, rest: string): string | null {
      const t = globalConfig().tracker;
      if (t.kind !== 'file' || !t.data_root) return null;
      if (!knowsProject(projectKey)) return null;
      return uploadPath(t.data_root, projectKey, rest);
    },

    async terminateAll(): Promise<{ terminated: number; per_project: Record<string, number> }> {
      const per_project: Record<string, number> = {};
      let terminated = 0;
      for (const runtime of projectHost.openProjects()) {
        const res = await runtime.orchestrator.terminateAll();
        per_project[runtime.projectId] = res.terminated;
        terminated += res.terminated;
      }
      return { terminated, per_project };
    },

    subscribeEvents(cb: (ev: DashboardEvent) => void): () => void {
      subscribers.add(cb);
      attach();
      return () => {
        subscribers.delete(cb);
        if (subscribers.size === 0) detach();
      };
    },
  };
}
