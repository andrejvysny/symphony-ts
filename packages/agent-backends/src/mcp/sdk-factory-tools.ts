import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type { FactoryPlan, FactoryTicketPlan, RequirementStatus } from '@symphony/shared';
import { z } from 'zod';

/** An independent verifier's judgement of one ticket. */
export interface VerdictSubmission {
  /** One entry per acceptance criterion, by its 1-based number. */
  criteria: Array<{ criterion: number; met: boolean; evidence: string }>;
  /** Defects that must be fixed although no single criterion names them (regressions, gamed tests). */
  blockingIssues: string[];
  summary: string;
}

/** A specialised reviewer's report. Only blocking findings stop a merge. */
export interface ReviewSubmission {
  findings: Array<{ severity: 'blocking' | 'advisory'; title: string; detail: string }>;
  summary: string;
}

/** The auditor's judgement of the whole specification, plus tickets that close the gaps. */
export interface AuditSubmission {
  requirements: Array<{ requirementId: string; status: RequirementStatus; evidence: string }>;
  followUps: FactoryTicketPlan[];
  summary: string;
}

/** What {@link validateAudit} checks an audit against. */
export interface AuditContext {
  /** Requirement ids in scope, all of which need a status. */
  requirementIds: string[];
  /** Ticket keys already used in this run. */
  existingKeys: string[];
  /** The deterministic gate failed on the integrated code, so a follow-up must repair it. */
  gateFailed: boolean;
  maxTickets: number;
}

/** Pseudo requirement id a follow-up carries when it repairs a failing verification command. */
export const GATE_REQUIREMENT = 'GATE';

/**
 * The one submission executor a factory stage exposes. A rejected submission comes back as an
 * `isError` tool result, so the agent corrects it in-session instead of the stage failing.
 */
export type FactoryToolDeps =
  | { stage: 'plan'; submit: (s: FactoryPlan) => Promise<{ ok: boolean; text: string }> }
  | { stage: 'verify'; submit: (s: VerdictSubmission) => Promise<{ ok: boolean; text: string }> }
  | { stage: 'review'; submit: (s: ReviewSubmission) => Promise<{ ok: boolean; text: string }> }
  | { stage: 'audit'; submit: (s: AuditSubmission) => Promise<{ ok: boolean; text: string }> };

const ticketSchema = z.object({
  key: z.string().describe('Short unique slug, e.g. "auth-login".'),
  title: z.string(),
  description: z
    .string()
    .describe(
      'What to build and why, naming the interfaces it shares with other tickets. The implementer sees only this ticket and the spec, never your conversation.',
    ),
  acceptance: z
    .array(z.string())
    .describe(
      'Observable conditions an independent verifier can check by running or reading code.',
    ),
  requirementIds: z.array(z.string()).describe('Requirement ids this ticket delivers.'),
  blockedBy: z
    .array(z.string())
    .default([])
    .describe('Keys of tickets that must be integrated before this one can start.'),
  complexity: z.enum(['simple', 'standard', 'complex']),
});

function reply(r: { ok: boolean; text: string }) {
  return { content: [{ type: 'text' as const, text: r.text }], isError: !r.ok };
}

/** Build the in-process MCP server for one factory stage. Call once PER RUN, like the order tools. */
export function buildFactorySdkMcpServer(deps: FactoryToolDeps): Record<string, unknown> {
  const tools =
    deps.stage === 'plan'
      ? [
          tool(
            'symphony_submit_spec_plan',
            'Submit the complete decomposition of the specification. Every requirement must be delivered by a ticket or listed in outOfScope with a reason. If the call returns an error, correct the plan and call again. After it is accepted, stop.',
            {
              summary: z.string().describe('The approach in a short paragraph.'),
              requirements: z
                .array(z.object({ id: z.string().describe('e.g. "R1"'), text: z.string() }))
                .describe('Every testable requirement in the specification.'),
              outOfScope: z
                .array(z.object({ requirementId: z.string(), reason: z.string() }))
                .default([]),
              assumptions: z
                .array(z.string())
                .default([])
                .describe('Decisions you made where the specification is silent or ambiguous.'),
              tickets: z.array(ticketSchema),
            },
            async (args) => reply(await deps.submit(args as FactoryPlan)),
          ),
        ]
      : deps.stage === 'verify'
        ? [
            tool(
              'symphony_submit_verdict',
              'Submit your verdict on the ticket: one entry per acceptance criterion with the evidence you observed. If the call returns an error, correct it and call again. After it is accepted, stop.',
              {
                criteria: z.array(
                  z.object({
                    criterion: z.number().int().describe('The criterion number from the prompt.'),
                    met: z.boolean(),
                    evidence: z
                      .string()
                      .describe('The command you ran and what it showed, or file:line.'),
                  }),
                ),
                blockingIssues: z
                  .array(z.string())
                  .default([])
                  .describe(
                    'Other defects that must be fixed before merging. Leave out style preferences.',
                  ),
                summary: z.string(),
              },
              async (args) => reply(await deps.submit(args as VerdictSubmission)),
            ),
          ]
        : deps.stage === 'review'
          ? [
              tool(
                'symphony_submit_review',
                'Submit your report. If the call returns an error, correct it and call again. After it is accepted, stop.',
                {
                  findings: z
                    .array(
                      z.object({
                        severity: z
                          .enum(['blocking', 'advisory'])
                          .describe('blocking: must be fixed first. advisory: worth knowing.'),
                        title: z.string().describe('The problem in one line.'),
                        detail: z
                          .string()
                          .describe(
                            'file:line, how to observe it, why it matters, and what would fix it.',
                          ),
                      }),
                    )
                    .default([]),
                  summary: z.string().describe('What you examined and your conclusion.'),
                },
                async (args) => reply(await deps.submit(args as ReviewSubmission)),
              ),
            ]
          : [
              tool(
                'symphony_submit_audit',
                'Submit the audit: a status with evidence for every requirement, and follow-up tickets that close every gap. If the call returns an error, correct it and call again. After it is accepted, stop.',
                {
                  requirements: z.array(
                    z.object({
                      requirementId: z.string(),
                      status: z.enum(['met', 'partial', 'unmet']),
                      evidence: z.string(),
                    }),
                  ),
                  followUps: z.array(ticketSchema).default([]),
                  summary: z.string(),
                },
                async (args) => reply(await deps.submit(args as AuditSubmission)),
              ),
            ];
  return {
    'symphony-factory': createSdkMcpServer({ name: 'symphony-factory', version: '0.1.0', tools }),
  };
}

/** The first dependency cycle among the tickets as a readable path, or null. */
function findCycle(tickets: FactoryTicketPlan[]): string | null {
  const byKey = new Map(tickets.map((t) => [t.key, t]));
  const done = new Set<string>();
  const visit = (key: string, trail: string[]): string | null => {
    const at = trail.indexOf(key);
    if (at >= 0) return [...trail.slice(at), key].join(' → ');
    if (done.has(key)) return null;
    for (const dep of byKey.get(key)?.blockedBy ?? []) {
      const cycle = visit(dep, [...trail, key]);
      if (cycle) return cycle;
    }
    done.add(key);
    return null;
  };
  for (const t of tickets) {
    const cycle = visit(t.key, []);
    if (cycle) return cycle;
  }
  return null;
}

function ticketErrors(
  tickets: FactoryTicketPlan[],
  requirementIds: Set<string>,
  existingKeys: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  const keys = new Set<string>();
  for (const t of tickets) {
    if (t.key.trim() === '') errors.push(`ticket "${t.title}" has an empty key`);
    if (t.title.trim() === '') errors.push(`ticket "${t.key}" has an empty title`);
    if (keys.has(t.key) || existingKeys.has(t.key)) errors.push(`duplicate ticket key "${t.key}"`);
    keys.add(t.key);
    if (t.acceptance.filter((a) => a.trim() !== '').length === 0)
      errors.push(`ticket "${t.key}" has no acceptance criteria`);
    if (t.requirementIds.length === 0) errors.push(`ticket "${t.key}" delivers no requirement`);
    for (const r of t.requirementIds)
      if (!requirementIds.has(r)) errors.push(`ticket "${t.key}" names unknown requirement "${r}"`);
  }
  for (const t of tickets)
    for (const b of t.blockedBy)
      if (!keys.has(b) && !existingKeys.has(b))
        errors.push(`ticket "${t.key}" is blocked by unknown ticket "${b}"`);
  const cycle = findCycle(tickets);
  if (cycle) errors.push(`dependency cycle: ${cycle}`);
  return errors;
}

/** Structural problems of a submitted decomposition; empty when it can be executed as is. */
export function validateSpecPlan(plan: FactoryPlan, maxTickets: number): string[] {
  const errors: string[] = [];
  if (plan.requirements.length === 0) errors.push('no requirements were extracted');
  if (plan.tickets.length === 0) errors.push('the plan has no tickets');
  if (plan.tickets.length > maxTickets)
    errors.push(`the plan has ${plan.tickets.length} tickets; the limit is ${maxTickets}`);
  const ids = new Set<string>();
  for (const r of plan.requirements) {
    if (ids.has(r.id)) errors.push(`duplicate requirement id "${r.id}"`);
    ids.add(r.id);
  }
  for (const o of plan.outOfScope) {
    if (!ids.has(o.requirementId))
      errors.push(`outOfScope names unknown requirement "${o.requirementId}"`);
    if (o.reason.trim() === '')
      errors.push(`outOfScope "${o.requirementId}" needs a reason for the operator`);
  }
  errors.push(...ticketErrors(plan.tickets, ids, new Set()));
  const covered = new Set([
    ...plan.tickets.flatMap((t) => t.requirementIds),
    ...plan.outOfScope.map((o) => o.requirementId),
  ]);
  const missing = [...ids].filter((id) => !covered.has(id));
  if (missing.length > 0)
    errors.push(`no ticket delivers and outOfScope does not list: ${missing.join(', ')}`);
  return errors;
}

/** Structural problems of a verdict on a ticket with `criteriaCount` acceptance criteria. */
export function validateVerdict(v: VerdictSubmission, criteriaCount: number): string[] {
  const errors: string[] = [];
  const seen = new Set<number>();
  for (const c of v.criteria) {
    if (c.criterion < 1 || c.criterion > criteriaCount)
      errors.push(`criterion ${c.criterion} does not exist (1–${criteriaCount})`);
    if (seen.has(c.criterion)) errors.push(`criterion ${c.criterion} is judged twice`);
    seen.add(c.criterion);
    if (c.evidence.trim() === '') errors.push(`criterion ${c.criterion} has no evidence`);
  }
  for (let n = 1; n <= criteriaCount; n++)
    if (!seen.has(n)) errors.push(`criterion ${n} is not judged`);
  return errors;
}

export function verdictPasses(v: VerdictSubmission): boolean {
  return v.criteria.every((c) => c.met) && v.blockingIssues.length === 0;
}

/** Structural problems of a review; empty when the author could act on every finding. */
export function validateReview(r: ReviewSubmission): string[] {
  const errors: string[] = [];
  if (r.summary.trim() === '') errors.push('the summary is empty');
  for (const [i, f] of r.findings.entries()) {
    if (f.title.trim() === '') errors.push(`finding ${i + 1} has no title`);
    if (f.detail.trim() === '') errors.push(`finding ${i + 1} ("${f.title}") has no detail`);
  }
  return errors;
}

export function reviewPasses(r: ReviewSubmission): boolean {
  return r.findings.every((f) => f.severity !== 'blocking');
}

/** Structural problems of an audit; empty when every requirement and every gap is accounted for. */
export function validateAudit(a: AuditSubmission, ctx: AuditContext): string[] {
  const errors: string[] = [];
  const inScope = new Set(ctx.requirementIds);
  const seen = new Set<string>();
  for (const r of a.requirements) {
    if (!inScope.has(r.requirementId))
      errors.push(`requirement "${r.requirementId}" is not in scope`);
    if (seen.has(r.requirementId)) errors.push(`requirement "${r.requirementId}" is judged twice`);
    seen.add(r.requirementId);
    if (r.evidence.trim() === '') errors.push(`requirement "${r.requirementId}" has no evidence`);
  }
  for (const id of ctx.requirementIds)
    if (!seen.has(id)) errors.push(`requirement "${id}" is not judged`);
  if (a.followUps.length > ctx.maxTickets)
    errors.push(`${a.followUps.length} follow-ups; the limit is ${ctx.maxTickets}`);
  const known = new Set([...ctx.requirementIds, GATE_REQUIREMENT]);
  errors.push(...ticketErrors(a.followUps, known, new Set(ctx.existingKeys)));
  const covered = new Set(a.followUps.flatMap((t) => t.requirementIds));
  for (const r of a.requirements)
    if (r.status !== 'met' && !covered.has(r.requirementId))
      errors.push(`requirement "${r.requirementId}" is ${r.status} but no follow-up closes it`);
  if (ctx.gateFailed && !covered.has(GATE_REQUIREMENT))
    errors.push(
      `the verification command failed: add a follow-up with requirementIds ["${GATE_REQUIREMENT}"]`,
    );
  if (a.followUps.length > 0 && !ctx.gateFailed && a.requirements.every((r) => r.status === 'met'))
    errors.push('every requirement is met, so there is nothing for a follow-up to close');
  return errors;
}
