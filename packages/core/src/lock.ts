import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

/**
 * Single-instance lock on a file-store `data_root`. Two orchestrator processes pointed at the same
 * data root would both dispatch the same tickets — the `claimed` dispatch lock is in-memory only, so
 * there is no cross-process guard without this. We take an exclusive `symphony.lock` file: if it
 * already names a LIVE process we refuse to start; a stale lock (dead pid / corrupt file) is
 * reclaimed. Best-effort — `process.kill(pid, 0)` liveness is POSIX; on platforms without it a stale
 * lock is simply reclaimed on the next start.
 */

const holderSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.string(),
  host: z.string(),
});
type Holder = z.infer<typeof holderSchema>;

export interface InstanceLock {
  readonly path: string;
  /** Release the lock (removes the file if we still own it). Idempotent. */
  release(): Promise<void>;
}

function isErrno(e: unknown, code: string): boolean {
  return typeof e === 'object' && e !== null && (e as NodeJS.ErrnoException).code === code;
}

/** True if a process with `pid` is currently running (EPERM = exists but not ours → alive). */
function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return isErrno(e, 'EPERM');
  }
}

async function readHolder(lockPath: string): Promise<Holder | null> {
  try {
    return holderSchema.parse(JSON.parse(await fs.readFile(lockPath, 'utf8')));
  } catch {
    return null;
  }
}

function makeLock(lockPath: string): InstanceLock {
  let released = false;
  return {
    path: lockPath,
    async release() {
      if (released) return;
      released = true;
      // Only remove if it's still ours — never delete a lock a successor reclaimed after a crash.
      const holder = await readHolder(lockPath);
      if (!holder || holder.pid === process.pid)
        await fs.rm(lockPath, { force: true }).catch(() => {});
    },
  };
}

/**
 * Acquire the single-instance lock for `dataRoot`, creating the directory if needed. Throws with an
 * operator-facing message when another live Symphony process already owns it.
 */
export async function acquireInstanceLock(dataRoot: string): Promise<InstanceLock> {
  await fs.mkdir(dataRoot, { recursive: true });
  const lockPath = path.join(dataRoot, 'symphony.lock');
  const payload = JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
    host: os.hostname(),
  });
  // Two passes: create-exclusive; on EEXIST inspect the holder and either refuse (live) or reclaim
  // (stale) and retry once.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      return makeLock(lockPath);
    } catch (e) {
      if (!isErrno(e, 'EEXIST')) throw e;
      const holder = await readHolder(lockPath);
      if (holder && isAlive(holder.pid)) {
        throw new Error(
          `another Symphony process (pid ${holder.pid} on ${holder.host}, started ${holder.startedAt}) ` +
            `already owns data_root ${dataRoot}. Stop it first, or run against a different data_root.`,
        );
      }
      // Stale (dead pid) or corrupt lock → reclaim and retry the exclusive create.
      await fs.rm(lockPath, { force: true }).catch(() => {});
    }
  }
  throw new Error(`failed to acquire single-instance lock at ${lockPath}`);
}
