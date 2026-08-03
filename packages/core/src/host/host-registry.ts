import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectEntry } from '../config/schema.js';
import type { ConfigMutator, RawFrontMatter } from '../workflow/store.js';
import type { ProjectRuntime, ProjectStatus } from './project-runtime.js';

/** One row of the host's project list: the registry entry plus its live runtime state (if open). */
export interface ProjectSummary {
  project_id: string;
  name: string;
  repo: string | null;
  identifier: string;
  open: boolean;
  /** Present in the global WORKFLOW.md registry (a runtime can outlive its entry being deleted). */
  registered: boolean;
  status: ProjectStatus | null;
  last_error: string | null;
  started_at: string | null;
}

export interface SummarySources {
  entries: readonly ProjectEntry[];
  runtimes: ReadonlyMap<string, ProjectRuntime>;
  /** Projects whose last open FAILED (no runtime, but an operator-visible error). */
  errors: ReadonlyMap<string, string>;
}

/**
 * Registry rows first (in file order), then any open-but-unregistered runtime, then failed opens for
 * ids that are in neither — so nothing the operator can act on is invisible.
 */
export function summarizeProjects(sources: SummarySources): ProjectSummary[] {
  const out: ProjectSummary[] = [];
  const seen = new Set<string>();
  for (const entry of sources.entries) {
    seen.add(entry.project_id);
    out.push(summarize(entry.project_id, entry, true, sources));
  }
  for (const [projectId, runtime] of sources.runtimes) {
    if (seen.has(projectId)) continue;
    seen.add(projectId);
    out.push(summarize(projectId, runtime.entry(), false, sources));
  }
  for (const [projectId, message] of sources.errors) {
    if (seen.has(projectId)) continue;
    out.push({
      project_id: projectId,
      name: projectId,
      repo: null,
      identifier: 'SYM',
      open: false,
      registered: false,
      status: 'error',
      last_error: message,
      started_at: null,
    });
  }
  return out;
}

function summarize(
  projectId: string,
  entry: ProjectEntry,
  registered: boolean,
  sources: SummarySources,
): ProjectSummary {
  const runtime = sources.runtimes.get(projectId);
  const failure = sources.errors.get(projectId);
  return {
    project_id: projectId,
    name: entry.name,
    // An open project reports its RESOLVED repo (`~`/`$VAR`/relative already expanded).
    repo: runtime ? (runtime.config().workspace.repo ?? null) : entry.repo || null,
    identifier: entry.identifier ?? 'SYM',
    open: runtime !== undefined,
    registered,
    status: runtime ? runtime.status : failure !== undefined ? 'error' : null,
    last_error: runtime ? runtime.lastError : (failure ?? null),
    started_at: runtime ? new Date(runtime.startedAt).toISOString() : null,
  };
}

/** Registry mutator: flip one project's `open` flag in the raw front matter (no-op if absent). */
export function setProjectOpen(projectId: string, open: boolean): ConfigMutator {
  return (raw: RawFrontMatter) => {
    const projects = raw['projects'];
    if (!Array.isArray(projects)) return;
    for (const candidate of projects) {
      if (typeof candidate !== 'object' || candidate === null) continue;
      const entry = candidate as Record<string, unknown>;
      if (entry['project_id'] === projectId) entry['open'] = open;
    }
  };
}

/**
 * Best-effort removal of bridge endpoints left behind by a crashed run of THIS host (the instance
 * lock on `data_root` is what guarantees no live peer owns them). Without it a stale socket file
 * makes `startTrackerBridge` take its recovery path on every open. Windows named pipes vanish with
 * their process, so there is nothing to sweep there.
 */
export async function sweepStaleSockets(dataRoot: string | undefined): Promise<void> {
  if (process.platform === 'win32' || dataRoot === undefined) return;
  try {
    const dir = path.join(dataRoot, 'sockets');
    for (const name of await readdir(dir)) {
      if (!name.endsWith('.sock')) continue;
      await rm(path.join(dir, name), { force: true }).catch(() => undefined);
    }
  } catch {
    // no sockets dir yet — nothing to sweep
  }
  await rm(path.join(dataRoot, 'tracker.sock'), { force: true }).catch(() => undefined);
}
