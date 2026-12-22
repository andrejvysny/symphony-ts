import { execa } from 'execa';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noopLogger } from '../observability/logger.js';
import { makeIssue } from '../test-support.js';
import { WorkspaceManager } from './manager.js';

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe('WorkspaceManager (real git worktrees)', () => {
  let tmp: string;
  let repo: string;
  let root: string;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'symphony-wm-'));
    repo = path.join(tmp, 'source-repo');
    root = path.join(tmp, 'workspaces');
    await mkdir(repo, { recursive: true });
    const git = (args: string[]) => execa('git', args, { cwd: repo });
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test']);
    await writeFile(path.join(repo, 'README.md'), '# source\n');
    await git(['add', '.']);
    await git(['commit', '-m', 'init']);
  }, 30_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  it('clones once, creates a per-issue worktree + branch, reuses, and cleans up', async () => {
    const wm = new WorkspaceManager(
      { root, repo, branch_prefix: 'symphony/', mode: 'worktree', merge_on_accept: true },
      { timeout_ms: 60_000, after_create: 'echo created > .symphony-marker' },
    );
    await wm.init();

    const issue = makeIssue({ id: '1', identifier: 'MT-1' });
    const ws = await wm.createForIssue(issue);
    expect(ws.created).toBe(true);
    expect(ws.branch).toBe('symphony/MT-1');
    expect(await pathExists(ws.path)).toBe(true);
    // after_create hook ran in the worktree
    expect(await pathExists(path.join(ws.path, '.symphony-marker'))).toBe(true);
    // branch exists in the shared clone
    const branches = await execa('git', [
      '-C',
      path.join(root, '.repo'),
      'branch',
      '--list',
      'symphony/MT-1',
    ]);
    expect(branches.stdout).toContain('symphony/MT-1');

    // reuse → not created again
    const again = await wm.createForIssue(issue);
    expect(again.created).toBe(false);

    await wm.cleanup(issue);
    expect(await pathExists(ws.path)).toBe(false);
  }, 30_000);

  it('merges an accepted issue branch into base so the next worktree builds on top', async () => {
    const wm = new WorkspaceManager(
      { root, repo, branch_prefix: 'symphony/', mode: 'worktree', merge_on_accept: true },
      { timeout_ms: 60_000 },
    );
    await wm.init();

    // Issue 1: commit a file on its branch, then accept (merge into main).
    const i1 = makeIssue({ id: '1', identifier: 'MT-1' });
    const ws1 = await wm.createForIssue(i1);
    await writeFile(path.join(ws1.path, 'one.txt'), 'one\n');
    const git1 = (args: string[]) => execa('git', args, { cwd: ws1.path });
    // The shared clone has no inherited identity (CI runners lack a global one); set it on the
    // worktree (writes to the clone's common config) so the commit doesn't fail with empty ident.
    await git1(['config', 'user.email', 'test@example.com']);
    await git1(['config', 'user.name', 'Test']);
    await git1(['add', '.']);
    await git1(['commit', '-m', 'add one']);
    const res = await wm.integrate(i1);
    expect(res.merged).toBe(true);
    await wm.cleanup(i1);

    // Issue 2's worktree branches off the (now-merged) base → it contains issue 1's work.
    const ws2 = await wm.createForIssue(makeIssue({ id: '2', identifier: 'MT-2' }));
    expect(await pathExists(path.join(ws2.path, 'one.txt'))).toBe(true);
  }, 30_000);

  it('does not merge when merge_on_accept is off', async () => {
    const wm = new WorkspaceManager(
      { root, repo, branch_prefix: 'symphony/', mode: 'worktree', merge_on_accept: false },
      { timeout_ms: 60_000 },
    );
    await wm.init();
    const i1 = makeIssue({ id: '1', identifier: 'MT-1' });
    const ws1 = await wm.createForIssue(i1);
    await writeFile(path.join(ws1.path, 'one.txt'), 'one\n');
    const git1 = (args: string[]) => execa('git', args, { cwd: ws1.path });
    // The shared clone has no inherited identity (CI runners lack a global one); set it on the
    // worktree (writes to the clone's common config) so the commit doesn't fail with empty ident.
    await git1(['config', 'user.email', 'test@example.com']);
    await git1(['config', 'user.name', 'Test']);
    await git1(['add', '.']);
    await git1(['commit', '-m', 'add one']);
    expect(await wm.integrate(i1)).toEqual({ merged: false });
    await wm.cleanup(i1);
    const ws2 = await wm.createForIssue(makeIssue({ id: '2', identifier: 'MT-2' }));
    expect(await pathExists(path.join(ws2.path, 'one.txt'))).toBe(false);
  }, 30_000);

  it('reports a conflicting merge, leaves base clean, and keeps the branch', async () => {
    const wm = new WorkspaceManager(
      { root, repo, branch_prefix: 'symphony/', mode: 'worktree', merge_on_accept: true },
      { timeout_ms: 60_000 },
    );
    await wm.init();
    const commit = async (identifier: string, text: string) => {
      const issue = makeIssue({ id: identifier, identifier });
      const ws = await wm.createForIssue(issue);
      await writeFile(path.join(ws.path, 'README.md'), text);
      await execa('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-am', text], {
        cwd: ws.path,
      });
      return { issue, ws };
    };
    const a = await commit('MT-1', 'a');
    const b = await commit('MT-2', 'b');
    expect(await wm.integrate(a.issue)).toEqual({ merged: true });
    expect(await wm.integrate(b.issue)).toMatchObject({ merged: false, conflict: true });
    const shared = path.join(root, '.repo');
    const status = await execa('git', ['status', '--porcelain'], { cwd: shared });
    expect(status.stdout).toBe('');
    expect((await execa('git', ['show', 'main:README.md'], { cwd: shared })).stdout).toBe('a');

    // The factory's direction, base into branch, names the files and leaves the branch usable.
    expect(await wm.containsBase(b.issue)).toBe(false);
    const before = await wm.treeState(b.ws.path);
    expect(await wm.updateFromBase(b.issue)).toEqual({
      conflict: true,
      reason: 'conflicts with "main" in README.md',
      base: 'main',
    });
    expect(await wm.treeState(b.ws.path)).toEqual(before);
  }, 30_000);

  it("passes the operator's git identity and ssh command through to git", async () => {
    const wm = new WorkspaceManager(
      { root, repo, branch_prefix: 'symphony/', mode: 'worktree', merge_on_accept: true },
      { timeout_ms: 60_000 },
    );
    await wm.init();
    const issue = makeIssue({ id: '1', identifier: 'MT-1' });
    const ws = await wm.createForIssue(issue);
    await writeFile(path.join(ws.path, 'one.txt'), 'one\n');
    await execa('git', ['add', '.'], { cwd: ws.path });
    await execa('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-m', 'one'], {
      cwd: ws.path,
    });
    vi.stubEnv('GIT_AUTHOR_NAME', 'Operator');
    expect(await wm.integrate(issue)).toEqual({ merged: true });
    const shared = path.join(root, '.repo');
    const author = await execa('git', ['log', '-1', '--format=%an', 'main'], { cwd: shared });
    expect(author.stdout).toBe('Operator');

    const marker = path.join(tmp, 'ssh-called');
    vi.stubEnv('GIT_SSH_COMMAND', `touch '${marker}'; false`);
    await execa('git', ['remote', 'set-url', 'origin', 'ssh://git@invalid.test/r.git'], {
      cwd: shared,
    });
    expect(await wm.syncBase()).toContain('cannot fetch the source repository');
    expect(await pathExists(marker)).toBe(true);
  }, 30_000);

  it('warns, but still starts, when an existing clone cannot be fetched', async () => {
    const warn = vi.fn();
    const open = () =>
      new WorkspaceManager(
        { root, repo, branch_prefix: 'symphony/', mode: 'worktree', merge_on_accept: true },
        { timeout_ms: 60_000 },
        { ...noopLogger, warn },
      );
    await open().init();
    await open().init();
    expect(warn).not.toHaveBeenCalled();

    await rm(repo, { recursive: true, force: true });
    const wm = open();
    await wm.init();
    expect(warn).toHaveBeenCalledOnce();
    const ws = await wm.createForIssue(makeIssue({ id: '1', identifier: 'MT-1' }));
    expect(ws.created).toBe(true);
  }, 30_000);
});
