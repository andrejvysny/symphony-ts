import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireInstanceLock } from './lock.js';

describe('acquireInstanceLock', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sym-lock-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('creates the lock file and refuses a second live acquire, then allows re-acquire after release', async () => {
    const lock = await acquireInstanceLock(dir);
    expect(await fs.readFile(lock.path, 'utf8')).toContain(String(process.pid));
    // The holder pid (ours) is alive → a second acquire refuses.
    await expect(acquireInstanceLock(dir)).rejects.toThrow(/already owns/);
    await lock.release();
    const lock2 = await acquireInstanceLock(dir);
    await lock2.release();
  });

  it('reclaims a stale lock whose pid is dead', async () => {
    const lockPath = path.join(dir, 'symphony.lock');
    // 2147483646 is effectively never a live pid → treated as stale and reclaimed.
    await fs.writeFile(lockPath, JSON.stringify({ pid: 2147483646, startedAt: 'x', host: 'h' }));
    const lock = await acquireInstanceLock(dir);
    expect(await fs.readFile(lock.path, 'utf8')).toContain(String(process.pid));
    await lock.release();
  });

  it('reclaims a corrupt lock file', async () => {
    await fs.writeFile(path.join(dir, 'symphony.lock'), 'not json');
    const lock = await acquireInstanceLock(dir);
    await lock.release();
  });

  it('creates a missing data_root directory', async () => {
    const nested = path.join(dir, 'a', 'b');
    const lock = await acquireInstanceLock(nested);
    expect(await fs.readFile(path.join(nested, 'symphony.lock'), 'utf8')).toContain(
      String(process.pid),
    );
    await lock.release();
  });

  it('release is idempotent and only removes our own lock', async () => {
    const lock = await acquireInstanceLock(dir);
    await lock.release();
    await lock.release(); // no throw
    // A different holder now owns it — our (already-released) lock must not delete theirs.
    await fs.writeFile(
      lock.path,
      JSON.stringify({ pid: 999999, startedAt: 'x', host: 'h' }),
      'utf8',
    );
    await lock.release();
    expect(await fs.readFile(lock.path, 'utf8')).toContain('999999');
  });
});
