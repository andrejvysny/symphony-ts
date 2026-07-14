import { spawn } from 'node:child_process';

/** Per-project dev-server config (structurally matches the inferred `dev_server` schema type). */
export interface DevServerConfigInput {
  start: string;
  stop?: string | undefined;
  url?: string | undefined;
}

/** Snapshot the dashboard renders. `configured` reflects whether the active project has a start cmd. */
export interface DevServerStatus {
  configured: boolean;
  running: boolean;
  pid?: number;
  url?: string;
  command?: string;
  startedAt?: number;
  /** Exit code of the most recent run once it has exited (null = killed by signal). */
  lastExitCode?: number | null;
  /** Tail of stdout/stderr captured when a run exits non-zero, for start-failure diagnostics. */
  lastError?: string;
}

/** A spawned long-lived process, abstracted so tests can substitute a fake (mirrors TmuxController). */
export interface DevProcessHandle {
  readonly pid: number | undefined;
  onStdout(cb: (chunk: string) => void): void;
  onStderr(cb: (chunk: string) => void): void;
  onExit(cb: (code: number | null) => void): void;
}

/** Injectable process controller (test seam). */
export interface DevServerSpawner {
  /** Spawn a long-lived `bash -lc <command>` as its own process-group leader. */
  spawn(command: string, opts: { cwd: string; env: NodeJS.ProcessEnv }): DevProcessHandle;
  /** Signal the whole process group of `pid` (negative-pid kill). */
  killGroup(pid: number, signal: NodeJS.Signals): void;
  /** Run a short-lived command to completion (custom stop command). */
  runToCompletion(command: string, opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<void>;
}

/** How long to wait after SIGTERM before escalating to SIGKILL on the process group. */
const KILL_GRACE_MS = 4000;
/** Max chars of combined stdout/stderr retained for failure diagnostics. */
const TAIL_CAP = 2000;

const defaultDelay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The real controller: `bash -lc` in a detached process group; group kill via `process.kill(-pid)`. */
export const defaultDevServerSpawner: DevServerSpawner = {
  spawn(command, opts) {
    const child = spawn('bash', ['-lc', command], {
      cwd: opts.cwd,
      env: opts.env,
      detached: true, // own process group → negative-pid kill takes children (vite/docker) with it
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    return {
      get pid() {
        return child.pid;
      },
      onStdout: (cb) => child.stdout?.on('data', cb),
      onStderr: (cb) => child.stderr?.on('data', cb),
      // 'exit' rather than 'close' so we react as soon as the process is gone.
      onExit: (cb) => child.on('exit', (code) => cb(code)),
    };
  },
  killGroup(pid, signal) {
    try {
      process.kill(-pid, signal); // negative pid = whole process group
    } catch {
      // ESRCH (already gone) — idempotent, ignore.
    }
  },
  async runToCompletion(command, opts) {
    await new Promise<void>((resolve) => {
      const child = spawn('bash', ['-lc', command], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: 'ignore',
      });
      child.on('exit', () => resolve());
      child.on('error', () => resolve());
    });
  },
};

interface RunningEntry {
  proc: DevProcessHandle;
  command: string;
  url?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stop?: string;
  startedAt: number;
  running: boolean;
  exited: Promise<void>;
}

/**
 * Owns at most ONE dev-server child at a time (only one project is active). Project-agnostic: the
 * caller supplies the active project's `dev_server` config + cwd on {@link start}. The orchestrator
 * only records handles it can abort; this manager instead directly owns the child, so it lives in
 * core (not the agent backends) and is wired through the CLI + dashboard source.
 */
export class DevServerManager {
  private current: RunningEntry | null = null;
  private lastExitCode: number | null | undefined;
  private lastError: string | undefined;
  /** In-flight stop, so concurrent stop() callers share one execution instead of double-killing. */
  private stopping: Promise<{ stopped: boolean }> | null = null;

  constructor(
    private readonly spawner: DevServerSpawner = defaultDevServerSpawner,
    private readonly now: () => number = () => Date.now(),
    private readonly delay: (ms: number) => Promise<void> = defaultDelay,
  ) {}

  isRunning(): boolean {
    return this.current?.running ?? false;
  }

  /** Build the status snapshot. `configured` comes from the caller (whether a start cmd exists). */
  status(configured: boolean): DevServerStatus {
    const cur = this.current;
    if (!cur || !cur.running) {
      return {
        configured,
        running: false,
        ...(this.lastExitCode !== undefined ? { lastExitCode: this.lastExitCode } : {}),
        ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      };
    }
    return {
      configured,
      running: true,
      ...(cur.proc.pid !== undefined ? { pid: cur.proc.pid } : {}),
      ...(cur.url !== undefined ? { url: cur.url } : {}),
      command: cur.command,
      startedAt: cur.startedAt,
    };
  }

  start(
    cfg: DevServerConfigInput,
    ctx: { cwd: string; env?: NodeJS.ProcessEnv },
  ): { started: boolean; reason?: string } {
    if (this.current?.running) return { started: false, reason: 'already_running' };
    this.lastExitCode = undefined;
    this.lastError = undefined;
    const env = { ...process.env, ...ctx.env };
    const proc = this.spawner.spawn(cfg.start, { cwd: ctx.cwd, env });
    let resolveExit!: () => void;
    const exited = new Promise<void>((r) => (resolveExit = r));
    const entry: RunningEntry = {
      proc,
      command: cfg.start,
      cwd: ctx.cwd,
      env,
      startedAt: this.now(),
      running: true,
      exited,
      ...(cfg.url !== undefined ? { url: cfg.url } : {}),
      ...(cfg.stop !== undefined ? { stop: cfg.stop } : {}),
    };
    let tail = '';
    const collect = (chunk: string): void => {
      tail = (tail + chunk).slice(-TAIL_CAP);
    };
    proc.onStdout(collect);
    proc.onStderr(collect);
    proc.onExit((code) => {
      if (entry !== this.current) return; // superseded by a newer start
      entry.running = false;
      this.lastExitCode = code;
      if (code !== 0 && code !== null && tail.trim().length > 0) this.lastError = tail.trim();
      resolveExit();
    });
    this.current = entry;
    return { started: true };
  }

  /** Serialize concurrent stops (shutdown + operator click + project switch) to a single execution. */
  async stop(): Promise<{ stopped: boolean }> {
    if (this.stopping) return this.stopping;
    const run = this.doStop();
    this.stopping = run;
    try {
      return await run;
    } finally {
      this.stopping = null;
    }
  }

  private async doStop(): Promise<{ stopped: boolean }> {
    const cur = this.current;
    if (!cur) return { stopped: false };
    if (!cur.running) {
      this.current = null;
      return { stopped: false };
    }
    if (cur.stop) {
      // Custom stop command (e.g. `docker compose down`) — run to completion, best-effort.
      try {
        await this.spawner.runToCompletion(cur.stop, { cwd: cur.cwd, env: cur.env });
      } catch {
        // fall through to the group kill below as a backstop
      }
    }
    if (cur.running && cur.proc.pid !== undefined) {
      await this.killGracefully(cur.proc.pid, cur.exited, () => cur.running);
    }
    cur.running = false;
    this.current = null;
    return { stopped: true };
  }

  private async killGracefully(
    pid: number,
    exited: Promise<void>,
    stillRunning: () => boolean,
  ): Promise<void> {
    this.spawner.killGroup(pid, 'SIGTERM');
    await Promise.race([exited, this.delay(KILL_GRACE_MS)]);
    if (stillRunning()) this.spawner.killGroup(pid, 'SIGKILL');
  }
}
