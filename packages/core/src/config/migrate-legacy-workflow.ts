import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { absolutizeRawPaths } from '../host/project-config.js';
import { type Logger, noopLogger } from '../observability/logger.js';
import { parseWorkflowFile, serializeWorkflowFile } from '../workflow/loader.js';
import type { RawFrontMatter } from '../workflow/store.js';
import { isRemoteRepo, parseConfig, resolveConfig } from './resolve.js';

export interface LegacyWorkflowMigration {
  /** True when the global file was rewritten. */
  migrated: boolean;
  /** Why nothing was hoisted (set only when `migrated` is false). */
  reason?: string;
  /** Operator-facing lines describing exactly what moved. */
  notes: string[];
}

export interface MigrateLegacyWorkflowOptions {
  /** The `./WORKFLOW.md` found in the cwd (the pre-multi-project layout). */
  legacyPath: string;
  /** The host's global registry file (`~/.symphony/WORKFLOW.md`). */
  globalPath: string;
  logger?: Logger;
  /** Injectable existence probe (tests). */
  pathExists?: (p: string) => boolean;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `projects[]` entries that are usable objects with a string `project_id`. */
function projectEntries(raw: RawFrontMatter): Record<string, unknown>[] {
  const list = raw['projects'];
  if (!Array.isArray(list)) return [];
  return list.filter(
    (e): e is Record<string, unknown> =>
      isPlainObject(e) && typeof e['project_id'] === 'string' && e['project_id'].length > 0,
  );
}

function trackerProjectId(raw: RawFrontMatter): string | undefined {
  const tracker = raw['tracker'];
  if (!isPlainObject(tracker)) return undefined;
  const id = tracker['project_id'];
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/** Read + split a WORKFLOW.md; null when it doesn't exist or can't be parsed. */
function readWorkflow(file: string): { raw: RawFrontMatter; body: string } | null {
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const { frontMatter, promptBody } = parseWorkflowFile(content);
  return {
    raw: (isPlainObject(frontMatter) ? frontMatter : {}) as RawFrontMatter,
    body: promptBody,
  };
}

/** Temp-then-rename so a crash mid-write can never leave a truncated global registry. */
function writeAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw e;
  }
}

/**
 * One-time hoist of a pre-multi-project `./WORKFLOW.md` into the host's global registry
 * (`~/.symphony/WORKFLOW.md`), so a bare `symphony` run from anywhere sees the projects the operator
 * used to get by running `symphony` inside one repo.
 *
 * What moves: the legacy `projects[]` entries that the global file doesn't already have, plus
 * `tracker.project_id` when the global file has none (`ProjectHost.start()`'s `migrateOpenState`
 * then turns that into `open: true` on the matching entry). A legacy file with NEITHER is already a
 * plain per-project overrides file and is left alone.
 *
 * What never happens: an existing global key is never clobbered (only missing `projects[]` entries
 * are appended), and the legacy file is never modified — it stays put and becomes that project's
 * per-project overrides + prompt layer. Idempotent: a second run finds every entry registered and
 * no-ops.
 *
 * Relative paths in the legacy front matter are absolutized against the LEGACY file's directory
 * before they move (they would otherwise silently re-resolve against `~/.symphony`), and each
 * hoisted entry gets an explicit `workflow:` pin whenever the legacy file is not exactly the
 * `<repo>/<project_workflow_filename>` the per-project layer would look up by default.
 */
export function migrateLegacyWorkflow(opts: MigrateLegacyWorkflowOptions): LegacyWorkflowMigration {
  const logger = opts.logger ?? noopLogger;
  const pathExists = opts.pathExists ?? existsSync;
  const legacyAbs = path.resolve(opts.legacyPath);
  const globalAbs = path.resolve(opts.globalPath);
  const legacyDir = path.dirname(legacyAbs);
  const globalDir = path.dirname(globalAbs);
  const notes: string[] = [];

  if (legacyAbs === globalAbs)
    return { migrated: false, reason: 'the legacy file IS the global file', notes };

  const legacy = readWorkflow(legacyAbs);
  if (!legacy) return { migrated: false, reason: `cannot read ${legacyAbs}`, notes };

  const legacyProjectId = trackerProjectId(legacy.raw);
  if (projectEntries(legacy.raw).length === 0 && legacyProjectId === undefined)
    return {
      migrated: false,
      reason: 'no projects[] and no tracker.project_id — already a per-project overrides file',
      notes,
    };

  // Rewrite the legacy layer's relative paths against ITS directory before it moves.
  const source = absolutizeRawPaths(legacy.raw, legacyDir);

  // The set of entries this file wants to contribute: its own `projects[]`, plus a synthesized one
  // for a legacy active project that never got a registry entry (the pre-registry layout).
  const candidates = projectEntries(source);
  if (
    legacyProjectId !== undefined &&
    !candidates.some((e) => e['project_id'] === legacyProjectId)
  ) {
    const workspace = source['workspace'];
    const rawRepo = isPlainObject(workspace) ? workspace['repo'] : undefined;
    const repo = typeof rawRepo === 'string' && rawRepo.length > 0 ? rawRepo : legacyDir;
    if (repo === legacyDir)
      notes.push(
        `legacy file has no workspace.repo; using its own directory as the repo for "${legacyProjectId}"`,
      );
    candidates.push({ name: legacyProjectId, project_id: legacyProjectId, repo });
    notes.push(`synthesized a registry entry for legacy active project "${legacyProjectId}"`);
  }

  const globalFile = pathExists(globalAbs) ? readWorkflow(globalAbs) : null;

  let next: RawFrontMatter;
  let body: string;
  let hoisted: string[];
  if (!globalFile) {
    // No global file yet: the legacy front matter BECOMES the global config (body included, so
    // projects without their own WORKFLOW.md still get a prompt template).
    next = structuredClone(source);
    next['projects'] = candidates.map((e) => structuredClone(e));
    body = legacy.body;
    hoisted = candidates.map((e) => e['project_id'] as string);
    notes.push(`created ${globalAbs} from ${legacyAbs}`);
  } else {
    const known = new Set(projectEntries(globalFile.raw).map((e) => e['project_id'] as string));
    const missing = candidates.filter((e) => !known.has(e['project_id'] as string));
    const needsProjectId =
      legacyProjectId !== undefined && trackerProjectId(globalFile.raw) === undefined;
    if (missing.length === 0 && !needsProjectId)
      return {
        migrated: false,
        reason: 'every legacy project is already registered globally',
        notes,
      };
    next = structuredClone(globalFile.raw);
    body = globalFile.body;
    const list = Array.isArray(next['projects']) ? [...(next['projects'] as unknown[])] : [];
    for (const entry of missing) list.push(structuredClone(entry));
    next['projects'] = list;
    hoisted = missing.map((e) => e['project_id'] as string);
    if (missing.length > 0) notes.push(`appended ${missing.length} project(s) to ${globalAbs}`);
    if (needsProjectId) {
      const tracker = isPlainObject(next['tracker'])
        ? (next['tracker'] as Record<string, unknown>)
        : {};
      tracker['project_id'] = legacyProjectId;
      next['tracker'] = tracker;
      notes.push(`copied tracker.project_id="${legacyProjectId!}" (the global file had none)`);
    }
  }

  // Resolve once to learn each hoisted entry's absolute repo + the project-workflow filename, then
  // pin `workflow:` wherever the default `<repo>/<filename>` lookup would MISS the legacy file.
  let resolved;
  try {
    resolved = resolveConfig(parseConfig(next), globalDir);
  } catch (e) {
    const reason = `refusing to write ${globalAbs}: merged config is invalid (${(e as Error).message})`;
    logger.warn({ legacy: legacyAbs, global: globalAbs }, reason);
    return { migrated: false, reason, notes };
  }
  const filename = resolved.project_workflow_filename;
  const hoistedIds = new Set(hoisted);
  for (const entry of projectEntries(next)) {
    const id = entry['project_id'] as string;
    if (!hoistedIds.has(id) || entry['workflow'] !== undefined) continue;
    const repo = resolved.projects.find((p) => p.project_id === id)?.repo;
    const defaultLookup =
      repo !== undefined && !isRemoteRepo(repo) ? path.join(repo, filename) : undefined;
    if (defaultLookup === legacyAbs) continue;
    entry['workflow'] = legacyAbs;
    notes.push(`pinned workflow: ${legacyAbs} on "${id}" (its repo dir would not find it)`);
  }

  // NOTE: pinning `workspace_root`/`logs_root` to the legacy run's on-disk layout is deliberately
  // NOT done here — `migrateOpenState` owns that for the one legacy ACTIVE project (it runs next,
  // on this file). Doing it per hoisted entry would pin the shared tmpdir DEFAULTS onto every
  // project and de-namespace their worktrees/logs.
  writeAtomic(globalAbs, serializeWorkflowFile(next, body));
  notes.push(
    `migrated ${hoisted.length} project(s) into ${globalAbs}; ${legacyAbs} now serves as per-project overrides`,
  );
  return { migrated: true, notes };
}
