/**
 * Project registry CRUD for {@link DashboardHost}: list / create / update / remove.
 *
 * Two rules the multi-project host imposes:
 *   - every registry write goes through `ProjectHost.persistGlobal` (the host's serialized mutex),
 *     never `WorkflowStore.persist` directly, so two concurrent writes can't drop one another;
 *   - there is no "active" project. A project is `open` (has a live runtime) or not, and re-pointing
 *     an OPEN project's repo means `ProjectHost.reopen` — there is no live re-point in place.
 */

import { rm } from 'node:fs/promises';
import path from 'node:path';
import { listProjectKeys, scaffoldProject, seedStates } from '@symphony/tracker';
import type { ProjectEntry } from '../config/schema.js';
import type { SymphonyConfig } from '../config/resolve.js';
import { isBuiltinAgent } from '../pipeline/agents.js';
import type { ProjectHost } from '../host/project-host.js';
import { ProjectHostError } from '../host/project-host.js';
import type { WorkflowStore } from '../workflow/store.js';
import { devServerDTO, expandHome, mintProjectKey } from './shared.js';
import type {
  CreateProjectInput,
  MultiProjectDTO,
  ProjectsListDTO,
  UpdateProjectInput,
} from './types.js';

export interface ProjectOpsDeps {
  projectHost: ProjectHost;
  store: WorkflowStore;
}

/** The file-tracker `data_root`, or null when projects aren't file-backed (nothing to scaffold). */
function dataRootOf(config: SymphonyConfig): string | null {
  const t = config.tracker;
  return t.kind === 'file' && t.data_root ? t.data_root : null;
}

/** A valid issue-id prefix: starts with a letter, 2-6 chars, uppercase alnum. */
const IDENTIFIER_RE = /^[A-Z][A-Z0-9]{1,5}$/;

/**
 * Slug-derive an issue-id prefix from a project name for callers that don't supply one (the
 * create-modal always sends one via its own client-side `deriveIdentifier`; this is the
 * server-side fallback for direct API callers). Multi-word names become an initials acronym
 * (≤6 letters); a single word takes its first alnum chars (≤4). Falls back to 'SYM' when the
 * result doesn't satisfy `IDENTIFIER_RE` (e.g. nothing alnum survives, or it starts with a digit).
 */
function deriveIdentifier(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const candidate =
    words.length > 1
      ? words
          .map((w) => w[0])
          .join('')
          .toUpperCase()
          .slice(0, 6)
      : (words[0] ?? '').toUpperCase().slice(0, 4);
  return IDENTIFIER_RE.test(candidate) ? candidate : 'SYM';
}

/** The live counters + dev-server state of an OPEN project (nulls when it isn't open). */
function liveFields(
  deps: ProjectOpsDeps,
  projectId: string,
): Pick<MultiProjectDTO, 'counts' | 'dev_server_running'> {
  const runtime = deps.projectHost.get(projectId);
  if (!runtime) return { counts: null, dev_server_running: false };
  const snap = runtime.orchestrator.snapshot();
  return {
    counts: { running: snap.counts.running, blocked: snap.counts.blocked },
    dev_server_running: runtime.devServer()?.isRunning() ?? false,
  };
}

/**
 * Registry rows (with their live runtime state) first, then any scaffolded-but-unregistered project
 * dir under the file store's `data_root` — so nothing the operator can act on is invisible.
 */
export async function listProjects(deps: ProjectOpsDeps): Promise<ProjectsListDTO> {
  const config = deps.store.snapshot().config;
  const byEntry = new Map(config.projects.map((p) => [p.project_id, p]));
  const rows = new Map<string, MultiProjectDTO>();
  for (const summary of deps.projectHost.list()) {
    const entry = byEntry.get(summary.project_id);
    rows.set(summary.project_id, {
      project_id: summary.project_id,
      name: summary.name,
      repo: summary.repo,
      repo_path: expandHome(summary.repo),
      identifier: summary.identifier,
      registered: summary.registered,
      open: summary.open,
      status: summary.status,
      last_error: summary.last_error,
      started_at: summary.started_at,
      config_dir: entry?.config_dir ?? null,
      dev_server: devServerDTO(entry?.dev_server),
      ...liveFields(deps, summary.project_id),
    });
  }
  const dataRoot = dataRootOf(config);
  if (dataRoot) {
    for (const key of await listProjectKeys(dataRoot)) {
      if (rows.has(key)) continue;
      rows.set(key, {
        project_id: key,
        name: key,
        repo: null,
        repo_path: null,
        // The real prefix lives in the project's meta.json; the registry default is all we can
        // report without opening the store, and this row exists only to offer "register it".
        identifier: 'SYM',
        registered: false,
        open: false,
        status: null,
        last_error: null,
        started_at: null,
        config_dir: null,
        dev_server: null,
        counts: null,
        dev_server_running: false,
      });
    }
  }
  return { projects: [...rows.values()] };
}

/** The DTO for one project, read back from the live registry + runtime (after a write, or on demand). */
export function projectRow(deps: ProjectOpsDeps, projectId: string): MultiProjectDTO {
  const entry = deps.store.snapshot().config.projects.find((p) => p.project_id === projectId);
  const runtime = deps.projectHost.get(projectId);
  const repo = runtime ? (runtime.config().workspace.repo ?? null) : (entry?.repo ?? null);
  return {
    project_id: projectId,
    name: entry?.name ?? projectId,
    repo,
    repo_path: expandHome(repo),
    identifier: entry?.identifier ?? 'SYM',
    registered: entry !== undefined,
    open: runtime !== undefined,
    status: runtime?.status ?? null,
    last_error: runtime?.lastError ?? null,
    started_at: runtime ? new Date(runtime.startedAt).toISOString() : null,
    config_dir: entry?.config_dir ?? null,
    dev_server: devServerDTO(entry?.dev_server),
    ...liveFields(deps, projectId),
  };
}

/**
 * Register a new project: mint a unique path-safe key, validate the registry change, scaffold the
 * on-disk project dir, then persist. A failed persist removes the orphaned dir before rethrowing.
 */
export async function createProject(
  deps: ProjectOpsDeps,
  input: CreateProjectInput & { open?: boolean },
): Promise<MultiProjectDTO> {
  const config = deps.store.snapshot().config;
  const dataRoot = dataRootOf(config);
  if (!dataRoot) throw new Error('project creation requires a file tracker');
  const key = mintProjectKey(input.name, [
    ...config.projects.map((p) => p.project_id),
    ...(await listProjectKeys(dataRoot)),
  ]);
  // The create-modal always sends one; a direct API caller may omit it (or send blank) — the
  // declared `string` type is aspirational at this HTTP boundary, so check defensively.
  const identifier =
    typeof input.identifier === 'string' && input.identifier.trim()
      ? input.identifier.trim()
      : deriveIdentifier(input.name);
  const entry: ProjectEntry = {
    name: input.name,
    project_id: key,
    repo: input.repo,
    identifier,
    open: false, // the host flips this when the project actually opens
    ...(input.config_dir ? { config_dir: input.config_dir } : {}),
    ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
    ...(input.dev_server ? { dev_server: input.dev_server } : {}),
  };
  const mutate = (raw: Record<string, unknown>): void => {
    const list = Array.isArray(raw['projects']) ? (raw['projects'] as unknown[]) : [];
    list.push(entry);
    raw['projects'] = list;
  };
  // Validate the registry change BEFORE scaffolding so bad input can't orphan a project dir.
  deps.store.composeConfig(mutate);
  const t = config.tracker;
  await scaffoldProject({
    dataRoot,
    projectKey: key,
    seed: {
      identifier,
      states: seedStates(t.backlog_state, t.active_states, t.review_state, t.terminal_states),
    },
  });
  try {
    await deps.projectHost.persistGlobal(mutate);
  } catch (e) {
    // Writing the registry failed after scaffolding — remove the orphaned dir before surfacing.
    await rm(path.join(dataRoot, 'projects', key), { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw e;
  }
  return projectRow(deps, key);
}

/** Whether an update re-points something baked into the composed config at OPEN time. */
function needsReopen(entry: ProjectEntry, input: UpdateProjectInput): boolean {
  return input.repo !== undefined && input.repo !== entry.repo;
}

/**
 * Edit a registered project. Only `repo` forces a `reopen` (the workspace manager, bridge and log
 * tree are pinned at open time); `name`/`config_dir`/`env`/`dev_server` reach an open runtime on its
 * next poll through `ProjectComposer.reload`. A dev-server config change under a RUNNING dev server
 * stops it, so the operator restarts with the new command.
 */
export async function updateProject(
  deps: ProjectOpsDeps,
  projectId: string,
  input: UpdateProjectInput,
): Promise<MultiProjectDTO> {
  const entry = deps.store.snapshot().config.projects.find((p) => p.project_id === projectId);
  if (!entry)
    throw new ProjectHostError('not_registered', `project ${projectId} is not registered`);
  const mutate = (raw: Record<string, unknown>): void => {
    const list = Array.isArray(raw['projects'])
      ? (raw['projects'] as Array<Record<string, unknown>>)
      : [];
    for (const p of list) {
      if (p['project_id'] !== projectId) continue;
      if (input.name !== undefined) p['name'] = input.name;
      if (input.repo !== undefined) p['repo'] = input.repo;
      // config_dir: '' clears (inherit global); a value sets the per-project account.
      if (input.config_dir !== undefined) {
        if (input.config_dir === '') delete p['config_dir'];
        else p['config_dir'] = input.config_dir;
      }
      if (input.env !== undefined) {
        if (Object.keys(input.env).length === 0) delete p['env'];
        else p['env'] = input.env;
      }
      // dev_server: null clears it; an object with a non-empty `start` sets it.
      if (input.dev_server !== undefined) {
        if (input.dev_server === null || !input.dev_server.start.trim()) delete p['dev_server'];
        else {
          const d = input.dev_server;
          p['dev_server'] = {
            start: d.start.trim(),
            ...(d.stop && d.stop.trim() ? { stop: d.stop.trim() } : {}),
            ...(d.url && d.url.trim() ? { url: d.url.trim() } : {}),
          };
        }
      }
    }
    raw['projects'] = list;
  };
  deps.store.composeConfig(mutate); // validate before anything is written or torn down
  await deps.projectHost.persistGlobal(mutate);
  const runtime = deps.projectHost.get(projectId);
  // A dev server still running the OLD command would leave a stale handle behind the new config.
  const dev = runtime?.devServer();
  if (dev && input.dev_server !== undefined && dev.isRunning()) await dev.stop();
  if (runtime && needsReopen(entry, input)) await deps.projectHost.reopen(projectId);
  return projectRow(deps, projectId);
}

/** RFC 7386: objects merge, null removes, anything else replaces. */
function mergePatch(target: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const out = isObject(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = isObject(v) ? mergePatch(out[k], v) : v;
  }
  return out;
}

/**
 * Change an open project's pipeline settings (a JSON merge patch). They land in its registry entry;
 * a project that has none, because a single WORKFLOW.md was loaded, keeps them in that file.
 */
export async function updatePipeline(
  deps: ProjectOpsDeps,
  projectId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const runtime = deps.projectHost.get(projectId);
  if (!runtime) throw new ProjectHostError('project_not_open', `project ${projectId} is not open`);
  const known = runtime.config().pipeline.agents;
  const agents = (patch['agents'] ?? {}) as Record<string, Record<string, unknown> | null>;
  for (const [id, a] of Object.entries(agents))
    if (a && !isBuiltinAgent(id) && (known[id] ? a['instructions'] === null : !a['instructions']))
      throw new Error(`the reviewer "${id}" needs instructions`);
  const mutate = (raw: Record<string, unknown>): void => {
    const list = Array.isArray(raw['projects'])
      ? (raw['projects'] as Array<Record<string, unknown>>)
      : [];
    const target = list.find((p) => p['project_id'] === projectId) ?? raw;
    target['pipeline'] = mergePatch(target['pipeline'], patch);
  };
  deps.store.composeConfig(mutate); // validate before anything is written
  await deps.projectHost.persistGlobal(mutate);
  await deps.projectHost.refreshAll();
  await runtime.orchestrator.applyConfig();
}

/**
 * Unregister a project (its on-disk `<data_root>/projects/<id>` dir is kept — it reappears as an
 * unregistered project and can be re-added later). Refuses while the project is OPEN.
 */
export async function removeProject(
  deps: ProjectOpsDeps,
  projectId: string,
): Promise<{ removed: boolean }> {
  if (deps.projectHost.isOpen(projectId))
    throw new ProjectHostError(
      'project_open',
      `project "${projectId}" is open; close it before removing it from the registry`,
    );
  if (!deps.store.snapshot().config.projects.some((p) => p.project_id === projectId))
    throw new ProjectHostError('not_registered', `project ${projectId} is not registered`);
  await deps.projectHost.persistGlobal((raw) => {
    const list = Array.isArray(raw['projects']) ? (raw['projects'] as unknown[]) : [];
    raw['projects'] = list.filter((p) => (p as { project_id?: string }).project_id !== projectId);
  });
  return { removed: true };
}
