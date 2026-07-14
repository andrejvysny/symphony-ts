import { describe, it, expect } from 'vitest';
import { DevServerManager, type DevServerSpawner, type DevProcessHandle } from './manager.js';

/** A controllable fake process: capture callbacks, drive exit manually. */
class FakeProc implements DevProcessHandle {
  pid: number | undefined = 4242;
  private exitCbs: Array<(code: number | null) => void> = [];
  private outCbs: Array<(c: string) => void> = [];
  private errCbs: Array<(c: string) => void> = [];
  onStdout(cb: (c: string) => void): void {
    this.outCbs.push(cb);
  }
  onStderr(cb: (c: string) => void): void {
    this.errCbs.push(cb);
  }
  onExit(cb: (code: number | null) => void): void {
    this.exitCbs.push(cb);
  }
  emitStdout(c: string): void {
    for (const cb of this.outCbs) cb(c);
  }
  emitStderr(c: string): void {
    for (const cb of this.errCbs) cb(c);
  }
  exit(code: number | null): void {
    for (const cb of this.exitCbs) cb(code);
  }
}

function fakeSpawner(): {
  spawner: DevServerSpawner;
  procs: FakeProc[];
  signals: Array<{ pid: number; signal: string }>;
  stopCmds: string[];
} {
  const procs: FakeProc[] = [];
  const signals: Array<{ pid: number; signal: string }> = [];
  const stopCmds: string[] = [];
  const spawner: DevServerSpawner = {
    spawn: () => {
      const p = new FakeProc();
      procs.push(p);
      return p;
    },
    killGroup: (pid, signal) => {
      signals.push({ pid, signal });
    },
    runToCompletion: async (command) => {
      stopCmds.push(command);
    },
  };
  return { spawner, procs, signals, stopCmds };
}

const noDelay = (): Promise<void> => Promise.resolve();

describe('DevServerManager', () => {
  it('reports not-running before start', () => {
    const { spawner } = fakeSpawner();
    const m = new DevServerManager(spawner, () => 1000, noDelay);
    expect(m.isRunning()).toBe(false);
    expect(m.status(true)).toMatchObject({ configured: true, running: false });
  });

  it('start marks running with pid/url/command/startedAt', () => {
    const { spawner } = fakeSpawner();
    const m = new DevServerManager(spawner, () => 5000, noDelay);
    const res = m.start({ start: 'npm run dev', url: 'http://localhost:5173' }, { cwd: '/repo' });
    expect(res.started).toBe(true);
    expect(m.isRunning()).toBe(true);
    expect(m.status(true)).toMatchObject({
      configured: true,
      running: true,
      pid: 4242,
      url: 'http://localhost:5173',
      command: 'npm run dev',
      startedAt: 5000,
    });
  });

  it('refuses a second start while running', () => {
    const { spawner, procs } = fakeSpawner();
    const m = new DevServerManager(spawner, () => 1, noDelay);
    m.start({ start: 'a' }, { cwd: '/r' });
    const res = m.start({ start: 'b' }, { cwd: '/r' });
    expect(res).toEqual({ started: false, reason: 'already_running' });
    expect(procs).toHaveLength(1);
  });

  it('flips to not-running and records exit code when the process exits on its own', () => {
    const { spawner, procs } = fakeSpawner();
    const m = new DevServerManager(spawner, () => 1, noDelay);
    m.start({ start: 'x' }, { cwd: '/r' });
    procs[0]!.emitStderr('boom\n');
    procs[0]!.exit(1);
    expect(m.isRunning()).toBe(false);
    expect(m.status(true)).toMatchObject({ running: false, lastExitCode: 1, lastError: 'boom' });
  });

  it('stop without a custom command kills the process group (SIGTERM)', async () => {
    const { spawner, procs, signals } = fakeSpawner();
    const m = new DevServerManager(spawner, () => 1, noDelay);
    m.start({ start: 'x' }, { cwd: '/r' });
    // fake process exits promptly on SIGTERM
    const stopPromise = m.stop();
    procs[0]!.exit(null);
    const res = await stopPromise;
    expect(res).toEqual({ stopped: true });
    expect(signals[0]).toEqual({ pid: 4242, signal: 'SIGTERM' });
    expect(m.isRunning()).toBe(false);
  });

  it('escalates to SIGKILL when the group does not exit within grace', async () => {
    const { spawner, signals } = fakeSpawner();
    // never emit exit → grace elapses (noDelay resolves immediately)
    const m = new DevServerManager(spawner, () => 1, noDelay);
    m.start({ start: 'x' }, { cwd: '/r' });
    await m.stop();
    expect(signals.map((s) => s.signal)).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('uses the custom stop command instead of killing when configured', async () => {
    const { spawner, procs, signals, stopCmds } = fakeSpawner();
    const m = new DevServerManager(spawner, () => 1, noDelay);
    m.start({ start: 'docker compose up', stop: 'docker compose down' }, { cwd: '/r' });
    // custom stop command triggers the process to exit
    const stopPromise = m.stop();
    procs[0]!.exit(0);
    await stopPromise;
    expect(stopCmds).toEqual(['docker compose down']);
    // process already exited after the custom stop → no group signals needed
    expect(signals).toHaveLength(0);
    expect(m.isRunning()).toBe(false);
  });

  it('serializes concurrent stop() — custom stop command runs only once', async () => {
    const { spawner, procs, stopCmds } = fakeSpawner();
    const m = new DevServerManager(spawner, () => 1, noDelay);
    m.start({ start: 'x', stop: 'down' }, { cwd: '/r' });
    const p1 = m.stop();
    const p2 = m.stop();
    procs[0]!.exit(0);
    await Promise.all([p1, p2]);
    expect(stopCmds).toEqual(['down']);
  });

  it('serializes concurrent stop() — group SIGTERM sent only once', async () => {
    const { spawner, procs, signals } = fakeSpawner();
    const m = new DevServerManager(spawner, () => 1, noDelay);
    m.start({ start: 'x' }, { cwd: '/r' });
    const p1 = m.stop();
    const p2 = m.stop();
    procs[0]!.exit(null);
    await Promise.all([p1, p2]);
    expect(signals.filter((s) => s.signal === 'SIGTERM')).toHaveLength(1);
  });

  it('stop is a no-op when nothing is running', async () => {
    const { spawner } = fakeSpawner();
    const m = new DevServerManager(spawner, () => 1, noDelay);
    expect(await m.stop()).toEqual({ stopped: false });
  });
});
