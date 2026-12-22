import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { NormalizedIssue } from '@symphony/shared';
import { ConfigError } from '@symphony/shared';
import type { HooksConfig, WorkspaceConfig } from '../config/schema.js';
import { runHook, type HookOutcome } from './hooks.js';
import { treeState } from './git-worktree.js';
import type {
  BaseUpdate,
  IntegrateResult,
  IWorkspaceManager,
  TreeState,
  Workspace,
} from './manager.js';

const execFileAsync = promisify(execFile);

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout;
}

/**
 * Ensure `repo` is a usable git repository on a born branch, creating the folder + `git init` +
 * an initial commit when needed — so importing or switching to ANY folder "just works" in single_dir
 * mode. Existing repositories (and their commits) are left untouched. Returns the repo toplevel path.
 */
export async function ensureGitRepo(repo: string): Promise<string> {
  await mkdir(repo, { recursive: true });
  let top: string | undefined;
  try {
    top = (await runGit(['rev-parse', '--show-toplevel'], repo)).trim();
  } catch {
    top = undefined;
  }
  if (!top) {
    await runGit(['init', '-b', 'main'], repo);
    top = (await runGit(['rev-parse', '--show-toplevel'], repo)).trim();
  }
  const born = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], top)
    .then(() => true)
    .catch(() => false);
  if (!born) {
    // Born the branch with the folder's current contents (or an empty commit) so the agent has a base.
    await runGit(['add', '-A'], top).catch(() => undefined);
    await runGit(
      [
        '-c',
        'user.name=Symphony',
        '-c',
        'user.email=symphony@local',
        'commit',
        '--allow-empty',
        '-m',
        'Initial commit',
      ],
      top,
    );
  }
  return top;
}

/**
 * Single-directory workspace manager (the default mode): the agent works DIRECTLY in `workspace.repo`
 * on its current branch, ONE task at a time (the orchestrator clamps concurrency to 1 in this mode).
 * No clone, no worktree — each task sees the previous task's committed changes on disk, so multi-task
 * projects accumulate on the checked-out branch (e.g. master). `cleanup()` is a no-op (it must never
 * delete the user's repo) and `integrate()` is a no-op (the agent already committed on the live
 * branch — nothing to merge).
 */
export class SingleDirWorkspaceManager implements IWorkspaceManager {
  private repoDir: string | undefined;

  constructor(
    private readonly workspace: WorkspaceConfig & { root: string },
    private readonly hooks: HooksConfig,
  ) {}

  async init(): Promise<void> {
    const repo = this.workspace.repo;
    if (!repo) throw new ConfigError('workspace.repo is required');
    // Provision the repo if needed (create + git init + initial commit) so switching to / importing
    // any folder works without manual setup.
    this.repoDir = await ensureGitRepo(repo);
  }

  async createForIssue(_issue: NormalizedIssue): Promise<Workspace> {
    return this.checkout();
  }

  private async checkout(): Promise<Workspace> {
    if (!this.repoDir) {
      throw new ConfigError('SingleDirWorkspaceManager.init() must run before createForIssue');
    }
    const branch = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], this.repoDir)).trim();
    if (branch === 'HEAD') {
      throw new ConfigError(
        `single_dir repo ${this.repoDir} is in detached HEAD; checkout a branch first`,
      );
    }
    return { path: this.repoDir, branch, created: false };
  }

  async runBeforeRun(issue: NormalizedIssue, ws: Workspace): Promise<HookOutcome> {
    return runHook(this.hooks, 'before_run', { cwd: ws.path, env: this.hookEnv(issue, ws) });
  }

  async runAfterRun(issue: NormalizedIssue, ws: Workspace): Promise<HookOutcome> {
    return runHook(this.hooks, 'after_run', { cwd: ws.path, env: this.hookEnv(issue, ws) });
  }

  /** No-op: the agent already committed on the live branch — nothing to merge. */
  async integrate(_issue: NormalizedIssue): Promise<IntegrateResult> {
    return { merged: false };
  }

  /** No-op: never delete the user's project directory. */
  async cleanup(_issue: NormalizedIssue): Promise<void> {
    /* intentionally empty */
  }

  // ---- factory: the repo itself is both workspace and integrated base ----
  async syncBase(): Promise<string | null> {
    return null;
  }

  async updateFromBase(_issue: NormalizedIssue): Promise<BaseUpdate> {
    return { conflict: false, base: null };
  }

  async restore(_ws: Workspace, _head: string): Promise<void> {
    /* intentionally empty: uncommitted changes here may be the user's */
  }

  async containsBase(_issue: NormalizedIssue): Promise<boolean> {
    return true;
  }

  async treeState(wsPath: string): Promise<TreeState> {
    return treeState(wsPath);
  }

  async createReview(_key: string): Promise<Workspace> {
    return this.checkout();
  }

  async removeReview(_key: string): Promise<void> {
    /* intentionally empty: it is the user's repo */
  }

  async deliver(_branch: string): Promise<string | null> {
    return null;
  }

  private hookEnv(issue: NormalizedIssue, ws: Workspace): Record<string, string> {
    return {
      SYMPHONY_ISSUE_IDENTIFIER: issue.identifier,
      SYMPHONY_ISSUE_ID: issue.id,
      SYMPHONY_WORKSPACE: ws.path,
      SYMPHONY_BRANCH: ws.branch,
      ...(this.workspace.repo ? { SYMPHONY_REPO: this.workspace.repo } : {}),
    };
  }
}
