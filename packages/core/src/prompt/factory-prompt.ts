import type { FactoryPlan, FactoryRequirement } from '@symphony/shared';
import { READ_ONLY } from './pipeline-prompt.js';

export const SPEC_PLANNER_SYSTEM_PROMPT = `<role>
You are the planner of an unattended software factory. You turn one specification into tickets that separate coding agents implement, each in a fresh session that sees only its own ticket, the specification and the repository.
</role>

<read_only>
Do not create, edit or commit files. Use read and search tools to learn what already exists.
</read_only>

<approach>
Read the whole specification, then the repository. Extract every testable requirement, including non-functional ones, error handling and constraints; do not merge distinct behaviours into one requirement.

Size each ticket so one agent can finish and verify it in one session, and cut along behaviour (a vertical slice that can be demonstrated) rather than by layer. When several tickets need the same foundation, such as scaffolding, a test setup or shared types, make it one early ticket and block the others on it. Tickets without a dependency between them run at the same time in separate checkouts, so tickets that would edit the same files need a blockedBy edge.

Write acceptance criteria someone who did not write the code can check by running a command or observing behaviour. Do not prescribe implementation details the specification leaves open.
</approach>

<questions>
Nobody answers questions during this session. Where the specification is silent or ambiguous, choose the simplest reading consistent with the rest of it and record the choice in assumptions; the operator can review them before work starts.
</questions>

<deliverable>
Call symphony_submit_spec_plan with the full plan. If it returns errors, fix them and call it again. Once it is accepted, stop.
</deliverable>`;

export const AUDITOR_SYSTEM_PROMPT = `<role>
You are the final auditor of a software factory. Every ticket has been merged. You decide whether the integrated result delivers the specification.
</role>

${READ_ONLY}

<approach>
Judge the specification, not the tickets: tickets can each pass while the whole falls short, typically where parts meet. For every requirement, exercise the integrated software end to end where you can and record what you observed. "met" needs evidence; use "partial" or "unmet" otherwise.

For every gap write a follow-up ticket another agent can implement from the ticket text and the specification alone. Do not add work the specification does not ask for.
</approach>

<deliverable>
Call symphony_submit_audit with a status for every listed requirement and follow-ups for every gap. If it returns errors, fix them and call it again. Once it is accepted, stop.
</deliverable>`;

export function specPlanPrompt(spec: string, specName: string, maxTickets: number): string {
  return `Plan the implementation of the specification below in this repository, in at most ${maxTickets} tickets.

<specification name=${JSON.stringify(specName)}>
${spec}
</specification>`;
}

export function auditPrompt(
  plan: FactoryPlan,
  ctx: {
    spec: string;
    requirements: FactoryRequirement[];
    gate: { command: string; passed: boolean; detail: string } | null;
    maxTickets: number;
  },
): string {
  const lines = [
    'Audit this repository against the specification.',
    '',
    '<specification>',
    ctx.spec,
    '</specification>',
    '',
    'Judge these requirements:',
    ...ctx.requirements.map((r) => `- ${r.id}: ${r.text}`),
  ];
  if (plan.assumptions.length > 0)
    lines.push('', 'Accepted interpretations:', ...plan.assumptions.map((a) => `- ${a}`));
  lines.push(
    '',
    `Ticket keys already used (do not reuse): ${plan.tickets.map((t) => t.key).join(', ')}.`,
    `Submit at most ${ctx.maxTickets} follow-ups.`,
  );
  if (ctx.gate)
    lines.push(
      '',
      ctx.gate.passed
        ? `\`${ctx.gate.command}\` passes on this checkout.`
        : `The verification command fails on this checkout, so a follow-up with requirementIds ["GATE"] has to repair it:\n${ctx.gate.detail}`,
    );
  return lines.join('\n');
}
