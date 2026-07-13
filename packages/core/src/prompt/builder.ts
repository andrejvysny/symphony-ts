import { Liquid } from 'liquidjs';
import type { NormalizedIssue } from '@symphony/shared';
import { ConfigError } from '@symphony/shared';
import { DEFAULT_PROMPT_STATE_NAMES, type PromptStateNames } from './system-prompt.js';

const DEFAULT_PROMPT = `You are working on an issue from the tracker.

Identifier: {{ issue.identifier }}
Title: {{ issue.title }}

{% if issue.description %}{{ issue.description }}{% else %}No description provided.{% endif %}`;

/** Liquid template input (SPEC §5.4): issue fields + attempt (null on first try). */
export interface PromptContext {
  issue: NormalizedIssue;
  attempt: number | null;
}

export class PromptBuilder {
  private readonly engine: Liquid;
  private readonly template: string;
  private readonly states: PromptStateNames;

  constructor(promptBody: string, states?: Partial<PromptStateNames>) {
    // Strict: unknown variables and filters MUST fail rendering (SPEC §5.4).
    this.engine = new Liquid({ strictVariables: true, strictFilters: true });
    this.template = promptBody.trim().length > 0 ? promptBody : DEFAULT_PROMPT;
    // Configured workflow state names for the continuation guidance (empty string = default).
    this.states = {
      review: states?.review || DEFAULT_PROMPT_STATE_NAMES.review,
      inProgress: states?.inProgress || DEFAULT_PROMPT_STATE_NAMES.inProgress,
    };
  }

  build(issue: NormalizedIssue, attempt: number | null): string {
    let body: string;
    try {
      body = this.engine.parseAndRenderSync(this.template, { issue, attempt });
    } catch (e) {
      throw new ConfigError(`prompt render failed: ${(e as Error).message}`);
    }
    // If this ticket was planned and the operator approved the plan, append it so the implementation
    // agent follows the agreed approach instead of re-deriving one (plan mode → execution handoff).
    const plan = issue.plan;
    if (plan?.status === 'approved' && plan.markdown && plan.markdown.trim().length > 0) {
      return `${body}\n\n---\n\nAn operator-approved implementation plan for this ticket follows. Follow it; deviate only with good reason, and note why in your summary comment.\n\n${plan.markdown.trim()}`;
    }
    return body;
  }

  /**
   * Finish-up nudge for the rare case where a delegation ends with the issue still active — the agent
   * stopped before parking it for review. Optionally enriched with the branch + a
   * `git status --porcelain` summary so the agent re-orients without re-deriving its cwd/state.
   * Deliberately carries NO turn-budget framing: the agent should finish or declare a blocker, not
   * pace itself across turns.
   */
  continuation(issue: NormalizedIssue, ctx: { branch?: string; gitStatus?: string } = {}): string {
    const lines = [
      `You stopped before parking ${issue.identifier}: "${issue.title}" for review — pick up where you left off and finish it now.`,
    ];
    if (ctx.branch) lines.push(`Branch: ${ctx.branch}.`);
    if (ctx.gitStatus !== undefined) {
      const status = ctx.gitStatus.trim();
      lines.push(
        status
          ? `Uncommitted changes so far:\n${status}`
          : 'Working tree is clean (no uncommitted changes yet).',
      );
    }
    lines.push(
      'First call tracker_get_task to re-read the issue — an operator may have answered a blocker ' +
        'or left new guidance in the comments since your last turn.',
      'Resume from your last commit — do not redo work you have already done. If the change is ' +
        'complete, verify it, commit, then post a summary comment with the verification output and ' +
        `commit SHA and move the issue to "${this.states.review}". If you are genuinely blocked, post a ` +
        'comment describing the specific blocker, then call AskUserQuestion with that question to ' +
        `park this run for an operator, leaving the issue in "${this.states.inProgress}".`,
    );
    return lines.join('\n');
  }
}
