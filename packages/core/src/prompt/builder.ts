import { Liquid } from 'liquidjs';
import type { NormalizedIssue } from '@symphony/shared';
import { ConfigError } from '@symphony/shared';
import { pipelineTicketBlock } from './pipeline-prompt.js';
import { DEFAULT_PROMPT_STATE_NAMES, type PromptStateNames } from './system-prompt.js';

// Pure task data + one protocol pointer — the operating contract itself lives in the system
// prompt (see system-prompt.ts), so the body never restates it (it would be paid twice per run).
const DEFAULT_PROMPT = `You have been assigned issue {{ issue.identifier }}.

<issue>
Identifier: {{ issue.identifier }}
Issue id (pass as task_id to the tracker tools): {{ issue.id }}
Title: {{ issue.title }}
{% if issue.priority %}Priority: {{ issue.priority }}
{% endif %}{% if issue.labels.size > 0 %}Labels: {{ issue.labels | join: ", " }}
{% endif %}Complexity: {{ issue.complexity }}
Description:
{% if issue.description %}{{ issue.description }}{% else %}(No description was provided. Treat the title as the specification; if it is too vague to implement safely, follow the blocked protocol.){% endif %}
</issue>

Implement this issue end to end, following your operating protocol.`;

/** Liquid template input (SPEC §5.4): issue fields + attempt (null on first try). */
export interface PromptContext {
  issue: NormalizedIssue;
  attempt: number | null;
}

/** Optional injectables for {@link PromptBuilder}. */
export interface PromptBuilderOptions {
  /**
   * Resolve an issue attachment's asset URL to an absolute on-disk path (or null if it can't be).
   * When provided, {@link PromptBuilder.build} appends the local paths of image attachments so the
   * agent can open them with its Read tool (Symphony runs locally; the dashboard URL isn't fetchable).
   */
  resolveAttachmentPath?: (url: string) => string | null;
}

export class PromptBuilder {
  private readonly engine: Liquid;
  private readonly template: string;
  private readonly states: PromptStateNames;
  private readonly resolveAttachmentPath?: (url: string) => string | null;

  constructor(promptBody: string, states?: Partial<PromptStateNames>, opts?: PromptBuilderOptions) {
    // Strict: unknown variables and filters MUST fail rendering (SPEC §5.4).
    this.engine = new Liquid({ strictVariables: true, strictFilters: true });
    this.template = promptBody.trim().length > 0 ? promptBody : DEFAULT_PROMPT;
    // Configured workflow state names for the continuation guidance (empty string = default).
    this.states = {
      review: states?.review || DEFAULT_PROMPT_STATE_NAMES.review,
      inProgress: states?.inProgress || DEFAULT_PROMPT_STATE_NAMES.inProgress,
    };
    if (opts?.resolveAttachmentPath) this.resolveAttachmentPath = opts.resolveAttachmentPath;
  }

  build(issue: NormalizedIssue, attempt: number | null): string {
    let body: string;
    try {
      // Default `complexity` in the render context: templates may reference {{ issue.complexity }}
      // unguarded, and strictVariables MUST NOT throw on issues stored before the field existed.
      const ctx = { issue: { ...issue, complexity: issue.complexity ?? 'standard' }, attempt };
      body = this.engine.parseAndRenderSync(this.template, ctx);
    } catch (e) {
      throw new ConfigError(`prompt render failed: ${(e as Error).message}`);
    }
    const attach = this.attachmentBlock(issue);
    if (attach) body = `${body}\n\n${attach}`;
    const quality = pipelineTicketBlock(issue);
    if (quality) body = `${body}\n\n${quality}`;
    // If this ticket was planned and the operator approved the plan, append it so the implementation
    // agent follows the agreed approach instead of re-deriving one (plan mode → execution handoff).
    const plan = issue.plan;
    if (plan?.status === 'approved' && plan.markdown && plan.markdown.trim().length > 0) {
      return `${body}\n\n---\n\nAn operator-approved implementation plan for this ticket follows. Follow it; deviate only with good reason, and note why in your summary comment.\n\n${plan.markdown.trim()}`;
    }
    return body;
  }

  /**
   * List the local file paths of the issue's attachments (usually pasted/uploaded screenshots) so the
   * agent can Read them for visual context. Returns '' when there's no resolver or no attachments.
   */
  private attachmentBlock(issue: NormalizedIssue): string {
    const resolve = this.resolveAttachmentPath;
    if (!resolve || !issue.attachments?.length) return '';
    const paths = issue.attachments
      .map((a) => ({ title: a.title, path: resolve(a.url) }))
      .filter((a): a is { title: string; path: string } => a.path !== null);
    if (paths.length === 0) return '';
    const lines = paths.map((a) => `- ${a.path}${a.title ? ` (${a.title})` : ''}`);
    return `This ticket has ${paths.length} attached file(s) on the local disk (usually screenshots). Open them with the Read tool for visual context:\n${lines.join('\n')}`;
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
      'Before posting your summary, audit each claim in it against a tool result you actually ' +
        'received this session.',
    );
    return lines.join('\n');
  }
}
