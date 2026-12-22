import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RunOptions, RunResult } from '../backend.js';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
const { ClaudeCodeSdkBackend } = await import('./claude-sdk-backend.js');

const base: RunOptions = { prompt: 'do it', cwd: process.cwd() };
const INIT = { type: 'system', subtype: 'init', session_id: 's1' };

/** Run against scripted messages (optionally throwing afterwards, as the SDK does on a non-zero exit). */
async function run(
  msgs: unknown[],
  opts: { run?: Partial<RunOptions>; command?: string; thenThrow?: string } = {},
): Promise<RunResult> {
  queryMock.mockImplementation(async function* () {
    for (const m of msgs) yield m;
    if (opts.thenThrow) throw new Error(opts.thenThrow);
  });
  const backend = new ClaudeCodeSdkBackend(opts.command ? { command: opts.command } : {});
  const gen = backend.run({ ...base, ...opts.run });
  for (;;) {
    const next = await gen.next();
    if (next.done) return next.value;
  }
}

const refused = (result: string, extra: object = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: true,
  result,
  usage: { input_tokens: 1, output_tokens: 0 },
  total_cost_usd: 0,
  num_turns: 1,
  ...extra,
});

describe('ClaudeCodeSdkBackend hardening', () => {
  it('launches the installed Claude Code, not the SDK-bundled copy', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sym-claude-'));
    const bin = path.join(dir, 'my-claude');
    await writeFile(bin, '#!/bin/sh\n');
    await chmod(bin, 0o755);
    try {
      await run([INIT, refused('x', { is_error: false })], { command: bin });
      expect(queryMock.mock.calls.at(-1)![0].options.pathToClaudeCodeExecutable).toBe(bin);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('treats a success-subtype result with is_error as the failure it is', async () => {
    const r = await run([
      INIT,
      { type: 'assistant', error: 'authentication_failed', message: { content: [] } },
      refused('Please run /login'),
    ]);
    expect(r).toMatchObject({
      status: 'error_execution',
      errorCategory: 'auth_required',
      retryable: false,
      error: 'Please run /login',
    });
  });

  it('turns a rejected usage window into a wait-until, even when the SDK then throws', async () => {
    const r = await run(
      [
        INIT,
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000 },
        },
        { type: 'assistant', error: 'rate_limit', message: { content: [] } },
        refused("You've hit your limit · resets 3pm"),
      ],
      { thenThrow: 'Claude Code process exited with code 1' },
    );
    expect(r).toMatchObject({
      status: 'error_execution',
      errorCategory: 'rate_limited',
      retryable: true,
      retryAt: 1_900_000_000_000,
    });
  });

  it('does not wait when a rejected window is covered by overage', async () => {
    const r = await run([
      INIT,
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000, isUsingOverage: true },
      },
      refused('done', { is_error: false }),
    ]);
    expect(r.status).toBe('success');
    expect(r.retryAt).toBeUndefined();
  });

  it('counts subagent tokens via modelUsage', async () => {
    const r = await run([
      INIT,
      refused('ok', {
        is_error: false,
        modelUsage: {
          a: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 5 },
          b: { inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 7 },
        },
      }),
    ]);
    expect(r).toMatchObject({
      inputTokens: 110,
      outputTokens: 22,
      cacheReadTokens: 5,
      cacheCreationTokens: 7,
    });
  });

  it('keeps plan mode read-only: canUseTool refuses writes, unproven Bash and leaving plan mode', async () => {
    await run([INIT, refused('ok', { is_error: false })], { run: { permissionMode: 'plan' } });
    const can = queryMock.mock.calls.at(-1)![0].options.canUseTool;
    for (const tool of ['Write', 'Edit', 'Bash', 'ExitPlanMode'])
      expect((await can(tool, {})).behavior, tool).toBe('deny');
    expect((await can('mcp__symphony-order__symphony_submit_order', {})).behavior).toBe('allow');

    await run([INIT, refused('ok', { is_error: false })]);
    const canWrite = queryMock.mock.calls.at(-1)![0].options.canUseTool;
    expect((await canWrite('Write', {})).behavior).toBe('allow');
  });
});
