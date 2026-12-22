import type { FactoryPlan, FactoryRequirement, FactoryTicketPlan } from '@symphony/shared';
import type { NormalizedIssue } from '@symphony/shared';

/** Cancel-type terminal states: the ticket's work was discarded, not integrated. */
export function isCancelState(name: string): boolean {
  return /cancel|duplicate/i.test(name);
}

/** Tickets in dependency order, otherwise keeping the plan's order. The plan is known to be acyclic. */
export function dependencyOrder(tickets: FactoryTicketPlan[]): FactoryTicketPlan[] {
  const byKey = new Map(tickets.map((t) => [t.key, t]));
  const out: FactoryTicketPlan[] = [];
  const seen = new Set<string>();
  const visit = (t: FactoryTicketPlan): void => {
    if (seen.has(t.key)) return;
    seen.add(t.key);
    for (const dep of t.blockedBy) {
      const d = byKey.get(dep);
      if (d) visit(d);
    }
    out.push(t);
  };
  for (const t of tickets) visit(t);
  return out;
}

/** Ticket body: the criteria are part of it so the board and `tracker_get_task` show them too. */
export function ticketDescription(t: FactoryTicketPlan, plan: FactoryPlan): string {
  const reqs = plan.requirements.filter((r) => t.requirementIds.includes(r.id));
  return [
    t.description.trim(),
    '',
    '## Acceptance criteria',
    ...t.acceptance.map((a) => `- ${a}`),
    ...(reqs.length > 0
      ? ['', '## Specification requirements', ...reqs.map((r) => `- ${r.id}: ${r.text}`)]
      : []),
  ].join('\n');
}

/**
 * Requirements the audit judges: all but those declared out of scope and those whose every ticket the
 * operator cancelled or deleted (an audit must not re-open what the operator dropped).
 */
export function requirementsInScope(
  plan: FactoryPlan,
  issues: NormalizedIssue[],
): FactoryRequirement[] {
  const state = new Map(issues.map((i) => [i.factory?.key, i.state]));
  const kept = new Set(
    plan.tickets
      .filter((t) => {
        const s = state.get(t.key);
        return s !== undefined && !isCancelState(s);
      })
      .flatMap((t) => t.requirementIds),
  );
  const excluded = new Set(plan.outOfScope.map((o) => o.requirementId));
  return plan.requirements.filter((r) => kept.has(r.id) && !excluded.has(r.id));
}
