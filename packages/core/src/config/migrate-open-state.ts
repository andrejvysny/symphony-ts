import { existsSync } from 'node:fs';
import path from 'node:path';
import type { SymphonyConfig } from './resolve.js';
import type { RawFrontMatter } from '../workflow/store.js';

export interface OpenStateMigration {
  changed: boolean;
  notes: string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * One-time migration from the legacy single-active-project model (`tracker.project_id`) to the
 * host's multi-project model (`projects[].open`): mark the legacy active project open and PIN its
 * on-disk layout (the pre-migration run used the un-namespaced global `workspace.root`/`logs_root`,
 * so an existing shared clone / log tree must not be orphaned by the new `<root>/<key>` namespacing).
 *
 * Mutates `raw` in place (the caller persists it) and is idempotent — once any entry is open it is a
 * no-op. `tracker.project_id` is deliberately left in place so an older binary still boots.
 */
export function migrateOpenState(
  raw: RawFrontMatter,
  opts: { pathExists?: (p: string) => boolean; resolvedGlobal: SymphonyConfig },
): OpenStateMigration {
  const pathExists = opts.pathExists ?? existsSync;
  const notes: string[] = [];

  const projects = Array.isArray(raw['projects']) ? (raw['projects'] as unknown[]) : undefined;
  if (projects?.some((p) => isPlainObject(p) && p['open'] === true))
    return { changed: false, notes };

  const projectId = opts.resolvedGlobal.tracker.project_id;
  if (projectId === undefined || projectId === '') return { changed: false, notes };

  const list = projects ?? [];
  let entry = list.find(
    (p): p is Record<string, unknown> => isPlainObject(p) && p['project_id'] === projectId,
  );
  if (!entry) {
    const repo = opts.resolvedGlobal.workspace.repo;
    if (repo === undefined)
      notes.push(`no workspace.repo configured; set projects[].repo for "${projectId}"`);
    entry = { name: projectId, project_id: projectId, repo: repo ?? '' };
    list.push(entry);
    notes.push(`synthesized a registry entry for legacy active project "${projectId}"`);
  }
  raw['projects'] = list;

  entry['open'] = true;
  notes.push(`opened "${projectId}" (migrated from tracker.project_id)`);

  const legacyRoot = opts.resolvedGlobal.workspace.root;
  if (pathExists(path.join(legacyRoot, '.repo', '.git'))) {
    entry['workspace_root'] = legacyRoot;
    notes.push(`pinned workspace_root to the existing shared clone at ${legacyRoot}`);
  }
  const legacyLogs = opts.resolvedGlobal.logs_root;
  if (pathExists(legacyLogs)) {
    entry['logs_root'] = legacyLogs;
    notes.push(`pinned logs_root to the existing log tree at ${legacyLogs}`);
  }

  return { changed: true, notes };
}
