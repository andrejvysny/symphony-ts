import { realpathSync } from 'node:fs';
import path from 'node:path';
import { isRemoteRepo, type SymphonyConfig } from '../config/resolve.js';
import type { ProjectEntry } from '../config/schema.js';
import type { WorkflowSnapshot, WorkflowStore } from '../workflow/store.js';
import { composeProjectConfig, type ComposedProjectConfig } from './project-config.js';

/**
 * Comparable form of a repo path: absolute + symlinks resolved, so `/tmp/r` and `/private/tmp/r`
 * (macOS) or a symlinked checkout can't both be opened as two "different" single_dir projects
 * writing the same working tree. Falls back to the absolute path when the repo isn't on disk yet.
 */
export function canonicalRepoPath(repo: string): string {
  const abs = path.resolve(repo);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/**
 * Where a project's own overrides+prompt file lives: the registry entry's explicit pin (already
 * absolute — `resolveConfig` expands it), else `<repo>/<project_workflow_filename>`. Null when the
 * repo is a remote URL (nothing local to read) or unset.
 */
export function projectWorkflowPath(
  entry: ProjectEntry,
  resolvedRepo: string | undefined,
  filename: string,
): string | null {
  if (entry.workflow !== undefined) return entry.workflow;
  if (resolvedRepo === undefined || isRemoteRepo(resolvedRepo)) return null;
  return path.join(resolvedRepo, filename);
}

/**
 * Recompose one open project's effective config from the two files that feed it (the host's global
 * WORKFLOW.md and, when present, the project's own), and answer "did anything change?" for the
 * orchestrator's per-cycle `reload` hook.
 *
 * Change detection is object identity of each store's {@link WorkflowSnapshot}: `WorkflowStore`
 * replaces `current`/`rawFrontMatter`/`body` together and only when the file's content hash moved,
 * so a new snapshot object is exactly "this file changed".
 */
export class ProjectComposer {
  private lastGlobal: WorkflowSnapshot | undefined;
  private lastProject: WorkflowSnapshot | undefined;
  /** Starts dirty so the FIRST poll cycle applies the composed config through the orchestrator's
   *  own reload path (which is what rebuilds the prompt builder + MCP executors). */
  private dirty = true;

  constructor(
    private readonly projectId: string,
    private readonly openTimeEntry: ProjectEntry,
    private readonly globalStore: WorkflowStore,
    private readonly projectStore?: WorkflowStore | undefined,
  ) {}

  /** The registry entry as it stands in the LIVE global config (falls back to the open-time copy). */
  entry(): ProjectEntry {
    const projects = this.globalStore.snapshot().config.projects;
    return projects.find((p) => p.project_id === this.projectId) ?? this.openTimeEntry;
  }

  /** Compose now, regardless of change state (used for the initial open). */
  compose(): ComposedProjectConfig {
    return composeProjectConfig({
      projectId: this.projectId,
      entry: this.entry(),
      global: this.globalStore.rawLayer(),
      ...(this.projectStore !== undefined ? { project: this.projectStore.rawLayer() } : {}),
    });
  }

  /** The orchestrator's `reload` hook: null ⇒ nothing changed, keep the current config. */
  reload(): { config: SymphonyConfig; promptBody: string } | null {
    if (!this.changed()) return null;
    this.markSeen();
    const { config, promptBody } = this.compose();
    return { config, promptBody };
  }

  /** Force the next {@link reload} to recompose (host-wide refresh). */
  invalidate(): void {
    this.dirty = true;
  }

  private changed(): boolean {
    if (this.dirty) return true;
    if (this.globalStore.snapshot() !== this.lastGlobal) return true;
    return this.projectStore !== undefined && this.projectStore.snapshot() !== this.lastProject;
  }

  private markSeen(): void {
    this.dirty = false;
    this.lastGlobal = this.globalStore.snapshot();
    this.lastProject = this.projectStore?.snapshot();
  }
}
