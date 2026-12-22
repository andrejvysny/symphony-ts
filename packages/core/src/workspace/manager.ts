import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { NormalizedIssue } from '@symphony/shared';
import { ConfigError } from '@symphony/shared';
import type { HooksConfig, WorkspaceConfig } from '../config/schema.js';
import { isRemoteRepo } from '../config/resolve.js';
import { noopLogger, type Logger } from '../observability/logger.js';
import { runHook, type HookOutcome } from './hooks.js';
import {
  addDetachedWorktree,
  addWorktree,
  containsBase,
  currentBranch,
  deliverBase,
  ensureSharedClone,
  mergeBaseInto,
  mergeIntoBase,
  removeWorktree,
  restoreCheckout,
  syncBaseWithOrigin,
  treeState,
  type SharedRepo,
} from './git-worktree.js';
import { assertUnderRoot, sanitizeIdentifier } from './path-safety.js';

export interface Workspace {
  path: string;
  branch: string;
  created: boolean;
}

/** Result of integrating an issue's work into the base branch on accept. */
export interface IntegrateResult {
  merged: boolean;
  conflict?: boolean;
  reason?: string;
}

/** Tracked content of a checkout: compare two of these to see whether anything changed it. */
export interface TreeState {
  head: string;
  /** `git status --porcelain` of tracked files plus a digest of their diff; '' when clean. */
  changes: string;
}

export interface BaseUpdate {
  conflict: boolean;
  reason?: string;
  /** The base branch's name; null in single_dir, which has none. */
  base: string | null;
}

/** The subset of workspace operations the orchestrator/worker depend on (injectable in tests). */
export interface IWorkspaceManager {
  /** Prepare the shared clone; must run before createForIssue (also called on project switch). */
  init(): Promise<void>;
  createForIssue(issue: NormalizedIssue): Promise<Workspace>;
  runBeforeRun(issue: NormalizedIssue, ws: Workspace): Promise<HookOutcome>;
  runAfterRun(issue: NormalizedIssue, ws: Workspace): Promise<HookOutcome>;
  /**
   * Integrate the issue's completed work into the base branch on accept (review→Done), called BEFORE
   * cleanup. worktree mode merges the issue branch into base; single_dir is a no-op (the agent already
   * committed on the live branch). On conflict, returns `{merged:false, conflict:true}` and leaves
   * base + branch untouched for manual resolution.
   */
  integrate(issue: NormalizedIssue): Promise<IntegrateResult>;
  cleanup(issue: NormalizedIssue): Promise<void>;

  // ---- factory ----
  /** Bring the base branch up to date with the source repo before a run. Null, or why it failed. */
  syncBase(): Promise<string | null>;
  /**
   * Merge the base branch into the issue's branch, so what gets verified is what will be merged.
   * No-op in single_dir. On conflict the merge is aborted and the branch is left as it was.
   */
  updateFromBase(issue: NormalizedIssue): Promise<BaseUpdate>;
  /** Whether the issue's branch already contains the base branch's tip (always true in single_dir). */
  containsBase(issue: NormalizedIssue): Promise<boolean>;
  treeState(wsPath: string): Promise<TreeState>;
  /**
   * Put a checkout Symphony owns back to `head`, dropping what a gate or verifier left in tracked
   * files. No-op in single_dir: uncommitted changes there may be the user's.
   */
  restore(ws: Workspace, head: string): Promise<void>;
  /** A checkout of the integrated base for a planner/auditor; single_dir returns the repo itself. */
  createReview(key: string): Promise<Workspace>;
  removeReview(key: string): Promise<void>;
  /**
   * Publish the base branch into the source repo as `branch`, without touching what is checked out
   * there. Returns the branch, or null when there is nothing to deliver to (single_dir works in the
   * repo directly; remote repos are never pushed to).
   */
  deliver(branch: string): Promise<string | null>;
}

export class WorkspaceManager implements IWorkspaceManager {
  private shared: SharedRepo | undefined;

  constructor(
    private readonly workspace: WorkspaceConfig & { root: string },
    private readonly hooks: HooksConfig,
    private readonly logger: Logger = noopLogger,
  ) {}

  /** Clone the shared repo once. Must be called before createForIssue. */
  async init(): Promise<void> {
    if (!this.workspace.repo) throw new ConfigError('workspace.repo is required');
    await mkdir(this.workspace.root, { recursive: true });
    const { repo, root } = this.workspace;
    this.shared = await ensureSharedClone(repo, root, (reason) =>
      this.logger.warn(
        { reason },
        'cannot fetch the source repository; continuing with the existing clone, which may be stale',
      ),
    );
  }

  private hookEnv(issue: NormalizedIssue, wsPath: string, branch: string): Record<string, string> {
    return {
      SYMPHONY_ISSUE_IDENTIFIER: issue.identifier,
      SYMPHONY_ISSUE_ID: issue.id,
      SYMPHONY_WORKSPACE: wsPath,
      SYMPHONY_BRANCH: branch,
      ...(this.workspace.repo ? { SYMPHONY_REPO: this.workspace.repo } : {}),
    };
  }

  private repo(): SharedRepo {
    if (!this.shared) throw new ConfigError('WorkspaceManager.init() must run first');
    return this.shared;
  }

  private base(): string {
    return this.workspace.base_branch ?? this.repo().defaultBranch;
  }

  async syncBase(): Promise<string | null> {
    return syncBaseWithOrigin(this.repo(), this.base());
  }

  async updateFromBase(issue: NormalizedIssue): Promise<BaseUpdate> {
    const ws = await this.createForIssue(issue);
    const base = this.base();
    // Only this branch gets merged later; commits the agent made elsewhere would be lost silently.
    const current = await currentBranch(ws.path);
    if (current !== ws.branch)
      return {
        conflict: true,
        reason: `the workspace is on "${current}" but the work must be committed on "${ws.branch}"`,
        base,
      };
    return { ...(await mergeBaseInto(this.repo(), ws.path, base)), base };
  }

  async restore(ws: Workspace, head: string): Promise<void> {
    await restoreCheckout(ws.path, ws.branch, head);
  }

  async containsBase(issue: NormalizedIssue): Promise<boolean> {
    return containsBase(this.repo(), this.branchFor(issue), this.base());
  }

  async treeState(wsPath: string): Promise<TreeState> {
    return treeState(wsPath);
  }

  async createReview(key: string): Promise<Workspace> {
    const wsPath = this.reviewPath(key);
    await removeWorktree(this.repo(), wsPath);
    await addDetachedWorktree(this.repo(), wsPath, this.base());
    const env = {
      SYMPHONY_ISSUE_IDENTIFIER: key,
      SYMPHONY_ISSUE_ID: key,
      SYMPHONY_WORKSPACE: wsPath,
      SYMPHONY_BRANCH: this.base(),
      ...(this.workspace.repo ? { SYMPHONY_REPO: this.workspace.repo } : {}),
    };
    // The same preparation a ticket workspace gets (dependency install etc.), or the gate cannot run.
    for (const hook of ['after_create', 'before_run'] as const) {
      const r = await runHook(this.hooks, hook, { cwd: wsPath, env });
      if (!r.ok) throw new ConfigError(`${hook} hook failed: ${r.error ?? 'unknown'}`);
    }
    return { path: wsPath, branch: this.base(), created: true };
  }

  async removeReview(key: string): Promise<void> {
    await removeWorktree(this.repo(), this.reviewPath(key));
  }

  private reviewPath(key: string): string {
    return assertUnderRoot(
      path.join(this.workspace.root, sanitizeIdentifier(key)),
      this.workspace.root,
    );
  }

  async deliver(branch: string): Promise<string | null> {
    const repo = this.workspace.repo;
    if (!repo || isRemoteRepo(repo)) return null;
    await deliverBase(this.repo(), repo, this.base(), branch);
    return branch;
  }

  branchFor(issue: NormalizedIssue): string {
    return `${this.workspace.branch_prefix}${issue.identifier}`;
  }

  /** Create (or reuse) the per-issue worktree; runs after_create on new ones. */
  async createForIssue(issue: NormalizedIssue): Promise<Workspace> {
    if (!this.shared)
      throw new ConfigError('WorkspaceManager.init() must run before createForIssue');
    const key = sanitizeIdentifier(issue.identifier);
    const candidate = path.join(this.workspace.root, key);
    const wsPath = assertUnderRoot(candidate, this.workspace.root);
    const branch = this.branchFor(issue);

    const base = this.workspace.base_branch ?? this.shared.defaultBranch;
    const { created } = await addWorktree(this.shared, wsPath, branch, base);

    if (created) {
      const outcome = await runHook(this.hooks, 'after_create', {
        cwd: wsPath,
        env: this.hookEnv(issue, wsPath, branch),
      });
      if (!outcome.ok) {
        throw new ConfigError(`after_create hook failed: ${outcome.error ?? 'unknown'}`);
      }
    }
    return { path: wsPath, branch, created };
  }

  async runBeforeRun(issue: NormalizedIssue, ws: Workspace): Promise<HookOutcome> {
    return runHook(this.hooks, 'before_run', {
      cwd: ws.path,
      env: this.hookEnv(issue, ws.path, ws.branch),
    });
  }

  async runAfterRun(issue: NormalizedIssue, ws: Workspace): Promise<HookOutcome> {
    return runHook(this.hooks, 'after_run', {
      cwd: ws.path,
      env: this.hookEnv(issue, ws.path, ws.branch),
    });
  }

  /** Merge the issue's branch into the base branch (skipped when merge_on_accept is off). */
  async integrate(issue: NormalizedIssue): Promise<IntegrateResult> {
    if (!this.shared || !this.workspace.merge_on_accept) return { merged: false };
    const base = this.workspace.base_branch ?? this.shared.defaultBranch;
    const branch = this.branchFor(issue);
    const r = await mergeIntoBase(this.shared, branch, base);
    if (r.conflict) {
      return {
        merged: false,
        conflict: true,
        reason: `merge conflict merging ${branch} into ${base}`,
      };
    }
    return { merged: r.merged };
  }

  /** Remove the worktree for a terminal issue (branch preserved). */
  async cleanup(issue: NormalizedIssue): Promise<void> {
    if (!this.shared) return;
    const key = sanitizeIdentifier(issue.identifier);
    const wsPath = path.join(this.workspace.root, key);
    const branch = this.branchFor(issue);
    await runHook(this.hooks, 'before_remove', {
      cwd: wsPath,
      env: this.hookEnv(issue, wsPath, branch),
    });
    await removeWorktree(this.shared, wsPath);
  }
}
