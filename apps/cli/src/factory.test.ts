import type { FactoryDetail, FactoryRun } from '@symphony/core';
import { describe, expect, it, vi } from 'vitest';
import { type FactoryPort, remoteFactory, runFactory } from './factory.js';

const spec = { text: '# Spec', name: 'spec.md' };

function run(over: Partial<FactoryRun>): FactoryRun {
  return {
    runId: 'f1',
    status: 'planning',
    specName: 'spec.md',
    specHash: 'other',
    specPath: '/s',
    autoApprove: false,
    materialized: [],
    audits: [],
    gapRounds: 0,
    stageFailures: 0,
    createdAt: '',
    updatedAt: '',
    ...over,
  };
}

/** A factory that walks through `states`, one per poll. */
function port(states: Array<Partial<FactoryRun>>, existing: FactoryRun[] = []) {
  let i = 0;
  const ok = async () => ({ ok: true as const, run: run({}) });
  return {
    runsForDisplay: vi.fn(async () => existing),
    detail: vi.fn(
      async (): Promise<FactoryDetail> => ({
        run: run(states[Math.min(i++, states.length - 1)]!),
        tickets: [],
        stages: [],
        costUsd: 1,
        stuck: states[Math.min(i, states.length) - 1]!.attention !== undefined,
      }),
    ),
    start: vi.fn(ok),
    approve: vi.fn(ok),
    resume: vi.fn(ok),
  } satisfies FactoryPort;
}

const base = { spec, print: () => {}, pollMs: 1 };

describe('runFactory', () => {
  it('asks before building and exits 0 only when completed', async () => {
    const states = [
      { status: 'planning' },
      { status: 'awaiting_approval' },
      { status: 'running' },
    ] as const;
    const good = port([...states, { status: 'completed' }]);
    expect(
      await runFactory({ ...base, factory: good, autoApprove: false, confirm: async () => true }),
    ).toBe(0);
    expect(good.approve).toHaveBeenCalledOnce();

    const bad = port([...states, { status: 'needs_attention' }]);
    expect(await runFactory({ ...base, factory: bad, autoApprove: true })).toBe(1);
  });

  it('builds nothing without approval', async () => {
    const f = port([{ status: 'awaiting_approval' }]);
    expect(
      await runFactory({ ...base, factory: f, autoApprove: false, confirm: async () => false }),
    ).toBe(1);
    expect(await runFactory({ ...base, factory: f, autoApprove: false })).toBe(1);
    expect(f.approve).not.toHaveBeenCalled();
  });

  it('ends when only the operator can move the run on', async () => {
    const f = port([{ status: 'running', attention: 'DM-1 is blocked: which port?' }]);
    const print = vi.fn();
    expect(await runFactory({ ...base, print, factory: f, autoApprove: true })).toBe(1);
    expect(print).toHaveBeenCalledWith(expect.stringContaining('which port?'));
  });

  it('continues an interrupted run of the same specification', async () => {
    const { createHash } = await import('node:crypto');
    const specHash = createHash('sha256').update(spec.text).digest('hex');
    const paused = run({ specHash, status: 'running', paused: { reason: 'x', at: '' } });
    const f = port([{ status: 'completed' }], [paused]);
    expect(await runFactory({ ...base, factory: f, autoApprove: true })).toBe(0);
    expect(f.resume).toHaveBeenCalledWith('f1');
    expect(f.start).not.toHaveBeenCalled();
  });
});

describe('remoteFactory', () => {
  it('says so when no host is running', async () => {
    await expect(
      remoteFactory({
        baseUrl: 'http://127.0.0.1:1',
        projectId: 'p',
        verb: 'status',
        autoApprove: false,
        print: () => {},
      }),
    ).rejects.toThrow('no symphony is listening');
  });
});
