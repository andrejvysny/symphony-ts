import { describe, expect, it } from 'vitest';
import { createSlotBudget, SlotPool, type SlotMember } from './slot-pool.js';

function makeMember(demand: number, onSlotFreed?: () => void): SlotMember {
  return {
    demand: () => demand,
    onSlotFreed: onSlotFreed ?? (() => {}),
  };
}

describe('SlotPool capacity', () => {
  it('respects capacity: third acquire fails, then succeeds after a release', () => {
    const pool = new SlotPool('impl', 2);
    expect(pool.tryAcquire('a')).not.toBeNull();
    expect(pool.tryAcquire('b')).not.toBeNull();
    const third = pool.tryAcquire('c');
    expect(third).toBeNull();

    const lease = pool.tryAcquire('a'); // still capacity-blocked, nothing to release yet
    expect(lease).toBeNull();
  });

  it('a released slot becomes acquirable again', () => {
    const pool = new SlotPool('impl', 2);
    const a = pool.tryAcquire('a')!;
    pool.tryAcquire('b');
    expect(pool.tryAcquire('c')).toBeNull();
    a.release();
    expect(pool.tryAcquire('c')).not.toBeNull();
  });
});

describe('SlotLease release', () => {
  it('is idempotent: double release frees exactly one slot', () => {
    const pool = new SlotPool('impl', 1);
    const lease = pool.tryAcquire('a')!;
    lease.release();
    lease.release();
    expect(pool.inUse()).toBe(0);
    // Capacity is 1 — a double release must not have credited two slots back.
    const b = pool.tryAcquire('b')!;
    expect(b).not.toBeNull();
    expect(pool.tryAcquire('c')).toBeNull();
  });
});

describe('SlotLease claim/abandon', () => {
  it('abandon before claim frees the slot', () => {
    const pool = new SlotPool('impl', 1);
    const lease = pool.tryAcquire('a')!;
    expect(lease.claimed).toBe(false);
    lease.abandon();
    expect(lease.released).toBe(true);
    expect(pool.inUse()).toBe(0);
  });

  it('abandon after claim is a no-op', () => {
    const pool = new SlotPool('impl', 1);
    const lease = pool.tryAcquire('a')!;
    lease.claim();
    lease.abandon();
    expect(lease.released).toBe(false);
    expect(pool.inUse()).toBe(1);
  });

  it('release after claim still frees the slot', () => {
    const pool = new SlotPool('impl', 1);
    const lease = pool.tryAcquire('a')!;
    lease.claim();
    lease.release();
    expect(lease.released).toBe(true);
    expect(pool.inUse()).toBe(0);
  });
});

describe('fairness', () => {
  it('reserves the next free slot for a starving, demanding project over an existing holder', () => {
    const pool = new SlotPool('impl', 2);
    pool.register('A', makeMember(1));
    pool.register('B', makeMember(1));
    pool.tryAcquire('A'); // A holds 1; free = 1

    expect(pool.availableFor('A')).toBe(0); // B is starving and demands → A gets none of the surplus
    expect(pool.availableFor('B')).toBe(1);

    expect(pool.tryAcquire('A')).toBeNull();
    expect(pool.tryAcquire('B')).not.toBeNull();
  });

  it('a non-demanding starving project does not reserve the floor', () => {
    const pool = new SlotPool('impl', 2);
    pool.register('A', makeMember(1));
    pool.register('B', makeMember(0)); // registered, zero runs, but nothing to dispatch
    pool.tryAcquire('A');

    expect(pool.availableFor('A')).toBe(1); // no starving demand → holder gets the surplus
  });
});

describe('deadlock-freedom', () => {
  it('the first acquire always succeeds when nothing is held, regardless of other starving demand', () => {
    const pool = new SlotPool('impl', 1);
    pool.register('A', makeMember(1));
    pool.register('B', makeMember(1));
    pool.register('C', makeMember(1));
    expect(pool.tryAcquire('A')).not.toBeNull();
  });
});

describe('setCapacity', () => {
  it('shrinking below inUse blocks new acquires but never kills existing leases', () => {
    const pool = new SlotPool('impl', 2);
    const a = pool.tryAcquire('a')!;
    const b = pool.tryAcquire('b')!;
    pool.setCapacity(1);

    expect(pool.tryAcquire('c')).toBeNull();
    expect(() => a.release()).not.toThrow();
    expect(() => b.release()).not.toThrow();
    expect(pool.inUse()).toBe(0);

    expect(pool.tryAcquire('c')).not.toBeNull();
    expect(pool.tryAcquire('d')).toBeNull(); // new cap is 1
  });
});

describe('release notification order', () => {
  it('notifies registered members round-robin starting after the releaser, releaser last', () => {
    const pool = new SlotPool('impl', 1);
    const notified: string[] = [];
    pool.register(
      'A',
      makeMember(0, () => notified.push('A')),
    );
    pool.register(
      'B',
      makeMember(0, () => notified.push('B')),
    );
    pool.register(
      'C',
      makeMember(0, () => notified.push('C')),
    );

    const lease = pool.tryAcquire('A')!;
    lease.release();

    expect(notified).toEqual(['B', 'C', 'A']);
  });

  it('a throwing member does not stop the others from being notified', () => {
    const pool = new SlotPool('impl', 1);
    const notified: string[] = [];
    pool.register(
      'A',
      makeMember(0, () => notified.push('A')),
    );
    pool.register('B', {
      demand: () => 0,
      onSlotFreed: () => {
        throw new Error('boom');
      },
    });
    pool.register(
      'C',
      makeMember(0, () => notified.push('C')),
    );

    const lease = pool.tryAcquire('A')!;
    expect(() => lease.release()).not.toThrow();
    expect(notified).toEqual(['C', 'A']);
  });
});

describe('unregister', () => {
  it('stops notifications but leaves outstanding leases releasing normally', () => {
    const pool = new SlotPool('impl', 1);
    const notified: string[] = [];
    pool.register(
      'A',
      makeMember(0, () => notified.push('A')),
    );
    pool.register(
      'B',
      makeMember(0, () => notified.push('B')),
    );

    const lease = pool.tryAcquire('A')!;
    pool.unregister('B');
    lease.release();

    expect(notified).toEqual(['A']);
    expect(lease.released).toBe(true);
  });

  it('tryAcquire is allowed for an unregistered projectId; registration only gates notifications', () => {
    const pool = new SlotPool('impl', 1);
    const lease = pool.tryAcquire('ghost');
    expect(lease).not.toBeNull();
    expect(() => lease!.release()).not.toThrow();
    expect(pool.inUse()).toBe(0);
  });
});

describe('stats() / inUseFor()', () => {
  it('tracks per-project usage and cleans up byProject at zero', () => {
    const pool = new SlotPool('impl', 3);
    const a1 = pool.tryAcquire('a')!;
    const a2 = pool.tryAcquire('a')!;
    const b1 = pool.tryAcquire('b')!;

    expect(pool.inUseFor('a')).toBe(2);
    expect(pool.inUseFor('b')).toBe(1);
    expect(pool.stats()).toEqual({ capacity: 3, inUse: 3, byProject: { a: 2, b: 1 } });

    a1.release();
    expect(pool.inUseFor('a')).toBe(1);
    a2.release();
    expect(pool.inUseFor('a')).toBe(0);
    expect(pool.stats().byProject).not.toHaveProperty('a');

    b1.release();
    expect(pool.stats()).toEqual({ capacity: 3, inUse: 0, byProject: {} });
  });
});

describe('createSlotBudget', () => {
  it('creates two pools with independent kinds and capacities', () => {
    const budget = createSlotBudget({ impl: 2, plan: 1 });
    expect(budget.impl.kind).toBe('impl');
    expect(budget.plan.kind).toBe('plan');
    expect(budget.impl.capacity()).toBe(2);
    expect(budget.plan.capacity()).toBe(1);

    expect(budget.impl.tryAcquire('a')).not.toBeNull();
    expect(budget.plan.inUse()).toBe(0); // impl acquisition does not touch the plan pool

    expect(budget.plan.tryAcquire('a')).not.toBeNull();
    expect(budget.plan.tryAcquire('b')).toBeNull(); // plan capacity is 1, already exhausted
  });
});
