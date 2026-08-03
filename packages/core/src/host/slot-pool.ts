/**
 * Process-global concurrency slot pool shared by N project `Orchestrator` instances (one host
 * process, one open project per orchestrator). Each orchestrator has its own async mutation queue,
 * so acquisition must happen SYNCHRONOUSLY at the dispatch decision point, before any `await` —
 * single-threaded JS makes a sync check+decrement atomic across instances, which is the only thing
 * that makes a shared budget safe without a real lock.
 *
 * Fairness: a project with zero running slots must eventually get one, even while other projects
 * keep the pool saturated — otherwise a newly-opened or momentarily-idle project starves forever
 * behind busier ones. `grantable()` reserves the next free slot for a starving (zero-run, demanding)
 * project instead of letting whichever orchestrator happens to poll first take it.
 */

export type SlotKind = 'impl' | 'plan';

/**
 * A held concurrency slot. Acquired synchronously at the dispatch decision point and stored on the
 * run entry before any `await`, so no two projects can observe the same free slot.
 */
export interface SlotLease {
  readonly kind: SlotKind;
  readonly projectId: string;
  readonly claimed: boolean;
  readonly released: boolean;
  /** Mark as owned by a live run entry; after this, `abandon()` is a no-op. */
  claim(): void;
  /** Return the slot. Idempotent. */
  release(): void;
  /** Release only if never claimed — the "acquired but never installed on an entry" error path. */
  abandon(): void;
}

/** What one project wants right now, so the pool can reserve a floor for a starving project. */
export interface SlotMember {
  demand(kind: SlotKind): number;
  onSlotFreed(kind: SlotKind): void;
}

export interface SlotPoolStats {
  capacity: number;
  inUse: number;
  byProject: Record<string, number>;
}

export class SlotPool {
  readonly kind: SlotKind;
  private cap: number;
  private used = 0;
  private readonly byProject = new Map<string, number>();
  // Map preserves insertion order; re-registering a projectId keeps its original slot in that
  // order (Map.set on an existing key does not move it) — matches "same id twice replaces the
  // member" without also perturbing round-robin notify order.
  private readonly members = new Map<string, SlotMember>();

  constructor(kind: SlotKind, capacity: number) {
    this.kind = kind;
    this.cap = capacity;
  }

  capacity(): number {
    return this.cap;
  }

  /** Live capacity (config hot-reload). Shrinking below inUse blocks new acquires only — never kills leases. */
  setCapacity(n: number): void {
    this.cap = n;
  }

  inUse(): number {
    return this.used;
  }

  inUseFor(projectId: string): number {
    return this.byProject.get(projectId) ?? 0;
  }

  stats(): SlotPoolStats {
    return {
      capacity: this.cap,
      inUse: this.used,
      byProject: Object.fromEntries(this.byProject),
    };
  }

  /** Same projectId twice replaces the member. */
  register(projectId: string, member: SlotMember): void {
    this.members.set(projectId, member);
  }

  /** Removes from notification list only; outstanding leases release normally. */
  unregister(projectId: string): void {
    this.members.delete(projectId);
  }

  /** SYNCHRONOUS. Returns null when nothing grantable. */
  tryAcquire(projectId: string): SlotLease | null {
    if (this.grantable(projectId) <= 0) return null;
    this.used += 1;
    this.byProject.set(projectId, this.inUseFor(projectId) + 1);
    return this.makeLease(projectId);
  }

  /** Fairness-adjusted free-slot hint (read-only). */
  availableFor(projectId: string): number {
    return this.grantable(projectId);
  }

  // Anti-deadlock + fairness core, shared by tryAcquire (>0 ⇒ grant) and availableFor.
  private grantable(projectId: string): number {
    const free = this.cap - this.used;
    if (free <= 0) return 0;
    if (this.used === 0) return free; // someone must go first — never deadlock
    if (this.inUseFor(projectId) === 0) return free; // a zero-run project always wins the next free slot

    let starving = 0;
    for (const [otherId, member] of this.members) {
      if (otherId === projectId) continue;
      if (this.inUseFor(otherId) === 0 && member.demand(this.kind) > 0) starving += 1;
    }
    return Math.max(free - starving, 0); // holders only take the surplus over starving projects
  }

  private releaseSlot(projectId: string): void {
    this.used = Math.max(this.used - 1, 0);
    const remaining = this.inUseFor(projectId) - 1;
    if (remaining <= 0) this.byProject.delete(projectId);
    else this.byProject.set(projectId, remaining);
    this.notifyFreed(projectId);
  }

  // Registration order rotated to start right after the releasing project, so the releaser is
  // notified last and can't get first refusal on the slot it just freed.
  private notifyFreed(releasingProjectId: string): void {
    const entries = [...this.members.entries()];
    const idx = entries.findIndex(([id]) => id === releasingProjectId);
    const rotated =
      idx === -1 ? entries : [...entries.slice(idx + 1), ...entries.slice(0, idx + 1)];
    for (const [, member] of rotated) {
      try {
        member.onSlotFreed(this.kind);
      } catch {
        // A member's callback must not be able to block the others from being notified. There's
        // no logger dependency at this layer, so the best we can do is isolate the failure here.
      }
    }
  }

  private makeLease(projectId: string): SlotLease {
    let claimed = false;
    let released = false;
    // Arrow function closes over the enclosing method's `this` — no aliasing needed.
    const doRelease = (): void => {
      if (released) return;
      released = true;
      this.releaseSlot(projectId);
    };
    return {
      kind: this.kind,
      projectId,
      get claimed() {
        return claimed;
      },
      get released() {
        return released;
      },
      claim() {
        claimed = true;
      },
      release: doRelease,
      abandon() {
        if (!claimed) doRelease();
      },
    };
  }
}

export interface SlotBudget {
  impl: SlotPool;
  plan: SlotPool;
}

export function createSlotBudget(caps: { impl: number; plan: number }): SlotBudget {
  return {
    impl: new SlotPool('impl', caps.impl),
    plan: new SlotPool('plan', caps.plan),
  };
}
