import { execFile } from 'node:child_process';
import { mkdir, readdir } from 'node:fs/promises';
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

/** Files the OS leaves behind; a folder with nothing else counts as empty. */
const OS_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/**
 * Ensure `repo` is a git repository with at least one commit. A missing or empty folder is set up
 * here. A folder that already has files is refused: committing them is the operator's decision, since
 * they may include secrets, nested repositories or more data than git can take. Existing repositories
 * are left untouched. Returns the repo toplevel path.
 */
export async function ensureGitRepo(repo: string): Promise<string> {
  await mkdir(repo, { recursive: true });
  const toplevel = async (): Promise<string> =>
    (await runGit(['rev-parse', '--show-toplevel'], repo)).trim();
  let top = await toplevel().catch(() => undefined);
  const born =
    top !== undefined &&
    (await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], top).then(
      () => true,
      () => false,
    ));
  if (top !== undefined && born) return top;

  const files = (await readdir(top ?? repo)).filter((f) => f !== '.git' && !OS_FILES.has(f));
  if (files.length > 0)
    throw new ConfigError(
      `${top ?? repo} ${top === undefined ? 'is not a git repository' : 'has no commits yet'} and already contains files. ` +
        `Symphony does not commit them for you: ${top === undefined ? 'run `git init`, ' : ''}list what must stay out in .gitignore, commit the rest, then open the project again.`,
    );
  if (top === undefined) {
    await runGit(['init', '-b', 'main'], repo);
    top = await toplevel();
  }
  // Agents need a commit to build on.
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
