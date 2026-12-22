import type { FactoryPlan, FactoryTicketPlan } from '@symphony/shared';
import { describe, expect, it } from 'vitest';
import {
  validateAudit,
  validateSpecPlan,
  validateVerdict,
  verdictPasses,
} from './sdk-factory-tools.js';

const ticket = (key: string, over: Partial<FactoryTicketPlan> = {}): FactoryTicketPlan => ({
  key,
  title: key,
  description: 'd',
  acceptance: ['works'],
  requirementIds: ['R1'],
  blockedBy: [],
  complexity: 'standard',
  ...over,
});
const plan = (over: Partial<FactoryPlan> = {}): FactoryPlan => ({
  summary: 's',
  requirements: [{ id: 'R1', text: 'one' }],
  outOfScope: [],
  assumptions: [],
  tickets: [ticket('a')],
  ...over,
});

describe('validateSpecPlan', () => {
  it('accepts a complete acyclic plan', () => {
    const p = plan({ tickets: [ticket('a'), ticket('b', { blockedBy: ['a'] })] });
    expect(validateSpecPlan(p, 5)).toEqual([]);
  });

  it('rejects a requirement nobody delivers unless it is out of scope with a reason', () => {
    const requirements = [
      { id: 'R1', text: 'one' },
      { id: 'R2', text: 'two' },
    ];
    expect(validateSpecPlan(plan({ requirements }), 5).join()).toContain('R2');
    const outOfScope = [{ requirementId: 'R2', reason: 'needs hardware' }];
    expect(validateSpecPlan(plan({ requirements, outOfScope }), 5)).toEqual([]);
    expect(
      validateSpecPlan(
        plan({ requirements, outOfScope: [{ requirementId: 'R2', reason: ' ' }] }),
        5,
      ),
    ).toHaveLength(1);
  });

  it.each([
    [
      'a cycle',
      [ticket('a', { blockedBy: ['b'] }), ticket('b', { blockedBy: ['a'] })],
      'a → b → a',
    ],
    ['an unknown blocker', [ticket('a', { blockedBy: ['x'] })], 'unknown ticket "x"'],
    ['a duplicate key', [ticket('a'), ticket('a')], 'duplicate ticket key'],
    ['missing acceptance', [ticket('a', { acceptance: [' '] })], 'no acceptance criteria'],
    [
      'an unknown requirement',
      [ticket('a', { requirementIds: ['R1', 'R9'] })],
      'unknown requirement "R9"',
    ],
    ['too many tickets', [ticket('a'), ticket('b'), ticket('c')], 'the limit is 2'],
  ])('rejects %s', (_name, tickets, message) => {
    expect(validateSpecPlan(plan({ tickets }), 2).join('\n')).toContain(message);
  });
});

describe('validateVerdict', () => {
  it('requires evidence for every criterion exactly once', () => {
    const c = (criterion: number, evidence = 'ran it') => ({ criterion, met: true, evidence });
    const v = (criteria: ReturnType<typeof c>[]) => ({ criteria, blockingIssues: [], summary: '' });
    expect(validateVerdict(v([c(1), c(2)]), 2)).toEqual([]);
    expect(validateVerdict(v([c(1)]), 2)).toEqual(['criterion 2 is not judged']);
    expect(validateVerdict(v([c(1), c(1), c(2)]), 2)).toHaveLength(1);
    expect(validateVerdict(v([c(1), c(2, '')]), 2)).toHaveLength(1);
    expect(validateVerdict(v([c(1), c(2), c(3)]), 2)).toHaveLength(1);
  });

  it('passes only with every criterion met and nothing blocking', () => {
    const met = { criterion: 1, met: true, evidence: 'e' };
    expect(verdictPasses({ criteria: [met], blockingIssues: [], summary: '' })).toBe(true);
    expect(verdictPasses({ criteria: [met], blockingIssues: ['x'], summary: '' })).toBe(false);
    expect(
      verdictPasses({ criteria: [{ ...met, met: false }], blockingIssues: [], summary: '' }),
    ).toBe(false);
  });
});

describe('validateAudit', () => {
  const ctx = { requirementIds: ['R1'], existingKeys: ['a'], gateFailed: false, maxTickets: 3 };
  const audit = (status: 'met' | 'unmet', followUps: FactoryTicketPlan[] = []) => ({
    requirements: [{ requirementId: 'R1', status, evidence: 'e' }],
    followUps,
    summary: '',
  });

  it('demands a follow-up for every gap, under a new key', () => {
    expect(validateAudit(audit('met'), ctx)).toEqual([]);
    expect(validateAudit(audit('unmet'), ctx).join()).toContain('no follow-up closes it');
    expect(validateAudit(audit('unmet', [ticket('b', { blockedBy: ['a'] })]), ctx)).toEqual([]);
    expect(validateAudit(audit('unmet', [ticket('a')]), ctx).join()).toContain('duplicate');
  });

  it('demands a repair when the verification command failed, and no busywork otherwise', () => {
    const failed = { ...ctx, gateFailed: true };
    expect(validateAudit(audit('met'), failed).join()).toContain('GATE');
    expect(
      validateAudit(audit('met', [ticket('fix', { requirementIds: ['GATE'] })]), failed),
    ).toEqual([]);
    expect(validateAudit(audit('met', [ticket('b')]), ctx).join()).toContain('nothing');
  });
});
