import { execa } from 'execa';

export interface CommandResult {
  passed: boolean;
  /** Why it failed plus the tail of its output (where test runners put their summary). */
  detail: string;
}

/** Output kept for the agent that has to fix the failure. */
const TAIL_CHARS = 8_000;

/**
 * Run one of the operator's commands. This is Symphony's own check: no agent can skip it, misreport
 * it, or talk its way past it.
 */
export async function runCommand(
  command: string,
  opts: { cwd: string; timeoutMs: number; signal: AbortSignal },
): Promise<CommandResult> {
  const r = await execa('bash', ['-lc', command], {
    cwd: opts.cwd,
    timeout: opts.timeoutMs,
    cancelSignal: opts.signal,
    // Test runners would otherwise start in watch mode or prompt.
    env: { CI: '1' },
    stdin: 'ignore',
    all: true,
    reject: false,
    maxBuffer: 50_000_000,
  });
  if (r.exitCode === 0 && !r.timedOut) return { passed: true, detail: '' };
  const why = r.timedOut
    ? `timed out after ${Math.round(opts.timeoutMs / 1000)} s`
    : r.exitCode !== undefined
      ? `exited with code ${r.exitCode}`
      : `did not complete: ${r.shortMessage ?? 'unknown error'}`;
  return {
    passed: false,
    detail: `\`${command}\` ${why}\n${(r.all ?? '').slice(-TAIL_CHARS)}`.trim(),
  };
}
