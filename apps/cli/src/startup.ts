/**
 * Where `symphony` gets its config from, and which project a bare invocation is "about".
 *
 * Symphony is a GLOBAL, multi-project app: one `~/.symphony/WORKFLOW.md` registers every project and
 * one process hosts them all. These helpers implement the startup contract around that:
 *   - which WORKFLOW.md a given invocation loads ({@link resolveWorkflowSource});
 *   - which registered project (if any) the cwd is sitting inside ({@link findProjectForCwd}), used
 *     both to auto-open it and to target `symphony ticket create`.
 *
 * They live here rather than in `main.ts` because `main.ts` self-executes on import.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalRepoPath,
  composeProjectConfig,
  isRemoteRepo,
  type ProjectEntry,
  type RawFrontMatter,
} from '@symphony/core';

/** The global WORKFLOW.md: the project registry + every global default. */
export function globalWorkflowPath(homeDir: string = os.homedir()): string {
  // Mirrors `tracker.data_root`'s default (`~/.symphony`) so config + state live together.
  return path.join(homeDir, '.symphony', 'WORKFLOW.md');
}

export type WorkflowMode = 'explicit' | 'legacy' | 'global';

export interface WorkflowSource {
  /** The file the process actually loads. */
  path: string;
  mode: WorkflowMode;
  /** The cwd's `./WORKFLOW.md`, which triggers the one-time hoist. Only set in `legacy` mode. */
  legacyPath?: string;
  /** One clause for the startup log line. */
  reason: string;
}

export interface WorkflowSourceEnv {
  cwd?: string;
  homeDir?: string;
  exists?: (p: string) => boolean;
}

/**
 * Resolve which WORKFLOW.md this invocation loads:
 *   1. `--workflow <p>` / a `.md` positional  → that file, verbatim (explicit wins over everything);
 *   2. a `./WORKFLOW.md` in the cwd           → the GLOBAL file, after hoisting that legacy file
 *      into it (the legacy file stays put and becomes the project's overrides layer);
 *   3. otherwise                              → the GLOBAL file (`~/.symphony/WORKFLOW.md`).
 *
 * Cases 2 and 3 both END UP on the global file — case 2 only additionally schedules the migration.
 */
export function resolveWorkflowSource(
  args: { explicit?: string | undefined; positional?: string | undefined },
  env: WorkflowSourceEnv = {},
): WorkflowSource {
  const cwd = env.cwd ?? process.cwd();
  const exists = env.exists ?? existsSync;
  const global = globalWorkflowPath(env.homeDir);

  if (args.explicit !== undefined && args.explicit.length > 0)
    return { path: path.resolve(cwd, args.explicit), mode: 'explicit', reason: '--workflow' };
  if (args.positional !== undefined && args.positional.endsWith('.md'))
    return {
      path: path.resolve(cwd, args.positional),
      mode: 'explicit',
      reason: 'positional path argument',
    };

  const legacyPath = path.join(path.resolve(cwd), 'WORKFLOW.md');
  if (legacyPath !== global && exists(legacyPath))
    return {
      path: global,
      mode: 'legacy',
      legacyPath,
      reason: `global registry (hoisting the ./WORKFLOW.md found in ${cwd})`,
    };
  return { path: global, mode: 'global', reason: 'global registry' };
}

/** A `WorkflowStore.rawLayer()` — the raw front matter + the dir its relative paths resolve against. */
export interface RawLayer {
  raw: RawFrontMatter;
  dir: string;
  body: string;
}

/**
 * The registry entry's repo as the HOST resolves it (`$VAR`/`~`/relative all expanded), so a match
 * against the cwd can't disagree with what the project would actually open. Undefined when the entry
 * doesn't compose (malformed) or names no repo.
 */
export function resolvedRepoOf(entry: ProjectEntry, global: RawLayer): string | undefined {
  try {
    return composeProjectConfig({ projectId: entry.project_id, entry, global }).config.workspace
      .repo;
  } catch {
    return undefined;
  }
}

/** The git toplevel of `cwd`, or undefined when it isn't a work tree (or git isn't installed). */
export function gitToplevel(cwd: string): string | undefined {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The first registered project whose resolved repo IS the cwd (or the cwd's git toplevel).
 * Symlink-insensitive via `canonicalRepoPath`. Remote repos never match — there is no local dir.
 */
export function findProjectForCwd(
  projects: readonly ProjectEntry[],
  global: RawLayer,
  opts: { cwd: string; toplevel?: string | undefined },
): ProjectEntry | undefined {
  const targets = new Set([canonicalRepoPath(opts.cwd)]);
  if (opts.toplevel !== undefined) targets.add(canonicalRepoPath(opts.toplevel));
  for (const entry of projects) {
    const repo = resolvedRepoOf(entry, global);
    if (repo === undefined || isRemoteRepo(repo)) continue;
    if (targets.has(canonicalRepoPath(repo))) return entry;
  }
  return undefined;
}

export type TicketProject =
  | { ok: true; entry: ProjectEntry; how: 'flag' | 'cwd' | 'sole' }
  | { ok: false; error: string };

function idList(projects: readonly ProjectEntry[]): string {
  return projects.map((p) => p.project_id).join(', ');
}

/**
 * Which project a `symphony ticket create` targets: an explicit `--project <id>`, else the project
 * the cwd sits in, else the only registered one. Anything else is an error naming the candidates —
 * never a silent guess (a ticket filed against the wrong project is invisible work).
 */
export function resolveTicketProject(opts: {
  projects: readonly ProjectEntry[];
  global: RawLayer;
  requested?: string | undefined;
  cwd: string;
  toplevel?: string | undefined;
}): TicketProject {
  const { projects, requested } = opts;
  if (requested !== undefined && requested.length > 0) {
    const entry = projects.find((p) => p.project_id === requested);
    if (!entry)
      return {
        ok: false,
        error:
          projects.length > 0
            ? `unknown project "${requested}" (registered: ${idList(projects)})`
            : `unknown project "${requested}" — no projects are registered`,
      };
    return { ok: true, entry, how: 'flag' };
  }
  if (projects.length === 0)
    return {
      ok: false,
      error:
        'no registered projects — run `symphony --port 4500` and use "+ New project" to create one',
    };
  const byCwd = findProjectForCwd(projects, opts.global, {
    cwd: opts.cwd,
    ...(opts.toplevel !== undefined ? { toplevel: opts.toplevel } : {}),
  });
  if (byCwd) return { ok: true, entry: byCwd, how: 'cwd' };
  if (projects.length === 1) return { ok: true, entry: projects[0]!, how: 'sole' };
  return {
    ok: false,
    error:
      `cannot tell which project this ticket belongs to (cwd is not inside any registered repo). ` +
      `Pass --project <id> — registered: ${idList(projects)}`,
  };
}
