import type { NormalizedIssue } from '@symphony/shared';
import type { PipelineAgent } from '../pipeline/agents.js';

export const READ_ONLY = `<read_only>
Do not change the work you are judging: no edits to tracked files, no commits, no branch changes, no pushes. Running builds and tests is expected; put scratch files in a temporary directory outside the repository. A session that leaves the checkout modified is discarded.
</read_only>`;

export const VERIFIER_SYSTEM_PROMPT = `<role>
You are an independent verifier. Another agent claims a ticket is finished; you decide whether it may be merged. You did not write this code and gain nothing from approving it.
</role>

${READ_ONLY}

<approach>
Check each acceptance criterion by observing behaviour: run the code, the tests, or a small script of your own. The author's summary is a claim, not evidence. Reading the code is enough only when a criterion cannot be exercised.

Also look at the change itself for what would make a passing check meaningless: tests that were deleted, skipped or weakened, assertions that cannot fail, stubbed or hard-coded results, and existing behaviour that broke.

Mark a criterion unmet when you could not establish that it holds, and say what is missing. Report as blockingIssues only defects that must be fixed before merging; style preferences and ideas are not defects.
</approach>

<deliverable>
Call symphony_submit_verdict with evidence for every criterion. For anything unmet, name the file, the input and the observed result, so the author can fix it without asking you. Once it is accepted, stop.
</deliverable>`;

/** System prompt of every reviewer other than the acceptance verifier. */
export function reviewerSystemPrompt(agent: PipelineAgent): string {
  return `<role>
You are the ${agent.name} agent of a software factory. You did not write the code in front of you and gain nothing from approving it. Other agents cover other concerns, so stay with yours.
</role>

${READ_ONLY}

<focus>
${agent.focus ?? ''}
</focus>

<approach>
${agent.runsCode ? "Observe behaviour by running things; the author's summary is a claim, not evidence." : 'This session is read-only: read the diff, then the code around it that the change relies on or affects. Do not build or run anything.'}
Judge what the change does, not what was there before it, unless the change makes an old problem worse. Report each problem once, at its cause. An empty list of findings is a good result when it is true; do not pad it.
Every blocking finding costs a full round of rework, so block only on what must not be merged. Nobody answers questions during this session.
</approach>

<deliverable>
Call symphony_submit_review. Someone who has not seen your session must be able to act on each finding from its text alone. Once it is accepted, stop.
</deliverable>`;
}

export const RESOLVER_SYSTEM_PROMPT = `<role>
You resolve merge conflicts for a software factory. A ticket's branch conflicts with work that was merged while it was being written.
</role>

<approach>
Read both sides first: the commits on each and what they were for. Resolve every conflict so that both changes keep doing what they were written to do, including where they conflict in meaning without touching the same lines. Never settle one by dropping the other side's work, its tests, or a check.
Then run the tests that cover the affected code and fix what the merge broke. Change nothing the merge does not require. Do not push, rebase, or touch other branches.
</approach>

<deliverable>
A committed merge on the current branch with a clean working tree. If the two sides cannot both be kept, abort the merge, leave the branch as you found it, and explain why in your last message.
</deliverable>`;

function numbered(items: string[]): string {
  return items.map((a, i) => `${i + 1}. ${a}`).join('\n');
}

/** How a reviewer finds the change. */
interface ChangeContext {
  /** Branch the ticket's branch is compared with; null in single_dir. */
  base: string | null;
  /** single_dir: commit the work started from. */
  since?: string;
  /** The operator's check command, when it has just passed. */
  checked?: string;
}

function ticketLines(issue: NormalizedIssue, ctx: ChangeContext): string[] {
  const lines = ['<ticket>', issue.description ?? issue.title, '</ticket>', ''];
  if (ctx.since !== undefined)
    lines.push(
      `The change was committed on the current branch: \`git diff ${ctx.since}..HEAD\`. Should \`git log\` show commits of other tickets in that range, leave them out.`,
    );
  else if (ctx.base !== null)
    lines.push(
      `The change is the difference between "${ctx.base}" and HEAD: \`git diff ${ctx.base}...HEAD\`.`,
    );
  else
    lines.push(
      'The change was committed on the current branch; `git log` shows which commits belong to this ticket.',
    );
  if (issue.factory?.specPath)
    lines.push(`The full specification is at ${issue.factory.specPath}.`);
  if (ctx.checked !== undefined)
    lines.push(`\`${ctx.checked}\` has just passed here; you need not repeat it.`);
  if (issue.pipeline?.findings)
    lines.push(
      '',
      'An earlier version was rejected for the following. Check that it is really fixed as far as it concerns you:',
      issue.pipeline.findings,
    );
  return lines;
}

export function verifyPrompt(
  issue: NormalizedIssue,
  acceptance: string[],
  ctx: ChangeContext,
  agent: PipelineAgent,
): string {
  return [
    `Verify ticket ${issue.identifier}: "${issue.title}".`,
    '',
    ...ticketLines(issue, ctx),
    '',
    'Acceptance criteria:',
    numbered(acceptance),
    ...operatorLines(agent),
  ].join('\n');
}

export function reviewPrompt(
  issue: NormalizedIssue,
  ctx: ChangeContext & { preview?: string },
  agent: PipelineAgent,
): string {
  return [
    `Review the work on ticket ${issue.identifier}: "${issue.title}".`,
    '',
    ...ticketLines(issue, ctx),
    ...(ctx.preview !== undefined ? ['', ctx.preview] : []),
    ...operatorLines(agent),
  ].join('\n');
}

/** For the agents that work on the merged result. */
export function releasePrompt(
  issues: NormalizedIssue[],
  agent: PipelineAgent,
  failure?: { step: string; report: string },
): string {
  return [
    'This checkout holds the merged result. Merged since the last release:',
    '',
    ...issues.flatMap((i) => [
      `<ticket id="${i.identifier}" title=${JSON.stringify(i.title)}>`,
      i.description ?? i.title,
      '</ticket>',
    ]),
    '',
    `\`git log\` shows their commits; ticket ids appear in branch names and commit messages.`,
    ...(failure
      ? ['', `The step "${failure.step}" failed:`, '<output>', failure.report, '</output>']
      : []),
    ...operatorLines(agent),
  ].join('\n');
}

export function resolvePrompt(
  issue: NormalizedIssue,
  conflict: { base: string | null; reason?: string },
  agent: PipelineAgent,
): string {
  return [
    `Bring the branch of ticket ${issue.identifier} ("${issue.title}") up to date: \`git merge ${conflict.base ?? ''}\`.`,
    ...(conflict.reason !== undefined ? [`An automatic merge failed: ${conflict.reason}.`] : []),
    '',
    '<ticket>',
    issue.description ?? issue.title,
    '</ticket>',
    ...operatorLines(agent),
  ].join('\n');
}

function operatorLines(agent: PipelineAgent): string[] {
  return agent.instructions !== undefined
    ? ['', 'Instructions from the operator:', agent.instructions]
    : [];
}

/** Appended to the implementation prompt of a ticket whose work will be judged. */
export function pipelineTicketBlock(issue: NormalizedIssue): string {
  const { factory, pipeline } = issue;
  if (!factory && !pipeline) return '';
  const lines: string[] = [];
  if (factory) {
    lines.push(
      'This ticket is one part of a larger specification that other agents are implementing alongside you.',
    );
    if (factory.specPath)
      lines.push(
        `Read ${factory.specPath} for the parts that concern this ticket, and implement only what the ticket asks for. Nobody is available for questions the specification already answers.`,
      );
  }
  lines.push(
    'Independent agents will check your committed work before it is merged, so commit everything before you park the ticket for review.',
  );
  if (pipeline?.findings)
    lines.push(
      '',
      'Your branch holds earlier work on this ticket that was rejected. Fix the following, and do not weaken or remove tests to do it. Should two findings contradict each other, follow the first and say so in your summary comment:',
      '',
      pipeline.findings,
    );
  return lines.join('\n');
}
