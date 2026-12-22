import { createHash } from 'node:crypto';
import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { simpleGit, type SimpleGit } from 'simple-git';

const SHARED_DIR_NAME = '.repo';

/**
 * simple-git strips every GIT_* and askpass variable from git's environment unless it is named here.
 * These are how an operator gives git its credentials, configuration and identity. Repository
 * overrides (GIT_DIR, GIT_WORK_TREE, ...) stay stripped: they would redirect our commands.
 */
const PASSED_GIT_ENV = [
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_SSH_VARIANT',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_TERMINAL_PROMPT',
  'GIT_SSL_CAINFO',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
];

/**
 * simple-git only rejects when a failed command wrote to stderr, but `git merge` reports conflicts on
 * stdout: a conflicted merge would resolve as if it had succeeded. Any non-zero exit is an error here.
 */
function openGit(dir?: string): SimpleGit {
  return simpleGit({
    ...(dir !== undefined ? { baseDir: dir } : {}),
    allowEnvironment: PASSED_GIT_ENV,
    errors(error, result) {
      if (error || result.exitCode === 0) return error;
      const output = Buffer.concat([...result.stdErr, ...result.stdOut])
        .toString()
        .trim();
      return Buffer.from(output || `git exited with code ${result.exitCode}`);
    },
  });
}

/** Per-shared-repo mutex: serialize worktree add/remove to avoid git index races. */
const locks = new Map<string, Promise<unknown>>();

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(
    key,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export interface SharedRepo {
  dir: string;
  git: SimpleGit;
  defaultBranch: string;
}

/**
 * Clone `repo` into <root>/.repo once; fetch on subsequent boots. A failed fetch is not fatal (we may
 * be offline) but leaves the clone stale, so it is reported through `onFetchError`.
 */
export async function ensureSharedClone(
  repo: string,
  root: string,
  onFetchError?: (reason: string) => void,
): Promise<SharedRepo> {
  await mkdir(root, { recursive: true });
  const dir = path.join(root, SHARED_DIR_NAME);
  return withLock(dir, async () => {
    if (!(await exists(path.join(dir, '.git')))) {
      await openGit().clone(repo, dir);
    } else {
      try {
        await openGit(dir).fetch(['--all', '--prune']);
      } catch (e) {
        onFetchError?.((e as Error).message.trim());
      }
    }
    const git = openGit(dir);
    // Agents commit and Symphony merges here. Without an identity both fail, and a failed merge is
    // indistinguishable from a conflict — so give our own clone one when the machine has none.
    const email = await git.raw(['config', 'user.email']).catch(() => '');
    if (email.trim() === '') {
      await git.addConfig('user.name', 'Symphony');
      await git.addConfig('user.email', 'symphony@local');
    }
    const defaultBranch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
    return { dir, git, defaultBranch };
  });
}

async function branchExists(git: SimpleGit, branch: string): Promise<boolean> {
  const out = await git.raw(['branch', '--list', branch]);
  return out.trim().length > 0;
}

/**
 * Create (or reuse) a worktree at `worktreePath` on branch `branch` off
 * `baseRef`. Returns whether the worktree was newly created.
 */
export async function addWorktree(
  shared: SharedRepo,
  worktreePath: string,
  branch: string,
  baseRef?: string,
): Promise<{ created: boolean }> {
  return withLock(shared.dir, async () => {
    if (await exists(worktreePath)) return { created: false };
    const base = baseRef ?? shared.defaultBranch;
    if (await branchExists(shared.git, branch)) {
      await shared.git.raw(['worktree', 'add', worktreePath, branch]);
    } else {
      await shared.git.raw(['worktree', 'add', worktreePath, '-b', branch, base]);
    }
    return { created: true };
  });
}

/** Remove a worktree (branch is intentionally preserved). */
export async function removeWorktree(shared: SharedRepo, worktreePath: string): Promise<void> {
  return withLock(shared.dir, async () => {
    if (!(await exists(worktreePath))) return;
    await shared.git.raw(['worktree', 'remove', '--force', worktreePath]);
  });
}

/**
 * Merge `branch` into `baseRef` inside the shared clone (worktree-mode integration on accept), so the
 * NEXT worktree — created off `baseRef` by name — builds on top. Returns whether it merged cleanly.
 * On conflict (or any merge failure) the merge is aborted so `baseRef` stays clean and `branch` is
 * preserved for manual resolution. Serialized on the shared-repo lock with worktree add/remove.
 */
export async function mergeIntoBase(
  shared: SharedRepo,
  branch: string,
  baseRef: string,
): Promise<{ merged: boolean; conflict: boolean }> {
  return withLock(shared.dir, async () => {
    if (!(await branchExists(shared.git, branch))) return { merged: false, conflict: false };
    await shared.git.raw(['checkout', baseRef]);
    try {
      await shared.git.raw(['merge', '--no-ff', '-m', `Merge ${branch} into ${baseRef}`, branch]);
      return { merged: true, conflict: false };
    } catch {
      await shared.git.raw(['merge', '--abort']).catch(() => undefined);
      return { merged: false, conflict: true };
    }
  });
}

/** A throwaway checkout of `ref` that owns no branch, so it can coexist with the base checkout. */
export async function addDetachedWorktree(
  shared: SharedRepo,
  worktreePath: string,
  ref: string,
): Promise<void> {
  await withLock(shared.dir, () =>
    shared.git.raw(['worktree', 'add', '--force', '--detach', worktreePath, ref]),
  );
}

/** Fetch the source repo and merge its base branch into ours. Null on success, else the reason. */
export async function syncBaseWithOrigin(shared: SharedRepo, base: string): Promise<string | null> {
  return withLock(shared.dir, async () => {
    try {
      await shared.git.fetch(['--all', '--prune']);
    } catch (e) {
      return `cannot fetch the source repository: ${(e as Error).message}`;
    }
    await shared.git.raw(['checkout', base]);
    const remote = await shared.git
      .raw(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`])
      .catch(() => '');
    if (remote.trim() === '') return null; // a base branch that only exists in our clone
    try {
      await shared.git.raw(['merge', '--no-edit', `origin/${base}`]);
      return null;
    } catch {
      await shared.git.raw(['merge', '--abort']).catch(() => undefined);
      return `"${base}" in the source repository conflicts with work merged in ${shared.dir}; merge them there first`;
    }
  });
}

/** Merge `base` into the branch checked out at `worktreePath`; a conflict is aborted and reported. */
export async function mergeBaseInto(
  shared: SharedRepo,
  worktreePath: string,
  base: string,
): Promise<{ conflict: boolean; reason?: string }> {
  return withLock(shared.dir, async () => {
    const git = openGit(worktreePath);
    try {
      await git.raw(['merge', '--no-edit', base]);
      return { conflict: false };
    } catch (e) {
      const files = await git.raw(['diff', '--name-only', '--diff-filter=U']).catch(() => '');
      await git.raw(['merge', '--abort']).catch(() => undefined);
      const list = files.trim().split('\n').filter(Boolean);
      return {
        conflict: true,
        reason:
          list.length > 0
            ? `conflicts with "${base}" in ${list.join(', ')}`
            : `cannot merge "${base}": ${(e as Error).message.trim()}`,
      };
    }
  });
}

export async function containsBase(
  shared: SharedRepo,
  branch: string,
  base: string,
): Promise<boolean> {
  const missing = await shared.git.raw(['rev-list', '--count', `${branch}..${base}`]);
  return missing.trim() === '0';
}

/** HEAD plus a fingerprint of uncommitted changes to TRACKED files (build output is ignored). */
export async function treeState(dir: string): Promise<{ head: string; changes: string }> {
  const git = openGit(dir);
  const head = (await git.revparse(['HEAD'])).trim();
  const status = (await git.raw(['status', '--porcelain', '--untracked-files=no'])).trimEnd();
  if (status === '') return { head, changes: '' };
  const digest = createHash('sha256')
    .update(await git.raw(['diff', 'HEAD', '--binary']))
    .digest('hex');
  return { head, changes: `${status}\n${digest}` };
}

/** Fast-forward (or create) `branch` in the repo at `target` to our base. Never forces. */
export async function deliverBase(
  shared: SharedRepo,
  target: string,
  base: string,
  branch: string,
): Promise<void> {
  await openGit(target).raw([
    'fetch',
    '--no-tags',
    shared.dir,
    `refs/heads/${base}:refs/heads/${branch}`,
  ]);
}

export async function currentBranch(dir: string): Promise<string> {
  return (await openGit(dir).revparse(['--abbrev-ref', 'HEAD'])).trim();
}

/** Force a Symphony-owned checkout back onto `branch` at `head`. */
export async function restoreCheckout(dir: string, branch: string, head: string): Promise<void> {
  const git = openGit(dir);
  await git.raw(['checkout', '--force', branch]);
  await git.raw(['reset', '--hard', head]);
}
