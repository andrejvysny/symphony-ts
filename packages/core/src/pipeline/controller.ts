import {
  reviewPasses,
  validateReview,
  validateVerdict,
  verdictPasses,
  type ReviewSubmission,
  type VerdictSubmission,
} from '@symphony/agent-backends';
import {
  newPipeline,
  stepRecord,
  type IssuePipeline,
  type NormalizedIssue,
  type PipelineMetrics,
  type PipelineOverview,
  type StageRecord,
  type StageStatus,
} from '@symphony/shared';
import {
  supportsBoard,
  supportsIssueCreation,
  supportsIssueWriter,
  type BoardReader,
  type IssueCreator,
  type IssueWriter,
  type Tracker,
} from '@symphony/tracker';
import { resolveAgentEnv } from '../config/agent-env.js';
import { isCancelState } from '../factory/tickets.js';
import {
  releasePrompt,
  RESOLVER_SYSTEM_PROMPT,
  resolvePrompt,
  reviewerSystemPrompt,
  reviewPrompt,
  VERIFIER_SYSTEM_PROMPT,
  verifyPrompt,
} from '../prompt/pipeline-prompt.js';
import type { IWorkspaceManager, Workspace } from '../workspace/manager.js';
import { agentInfo, enabledAgent, pipelineAgents, type PipelineAgent } from './agents.js';
import { runCommand } from './command.js';
import { Previews, type PreviewResult } from './previews.js';
import {
  judge,
  MAX_STAGE_FAILURES,
  tainted,
  unsubmitted,
  type Stage,
  type StageEnd,
  type StageFailure,
  type StageHost,
  type StageRunner,
} from './stages.js';

/** What the pipeline needs from the orchestrator and the factory. */
export interface PipelineHost extends StageHost {
  tracker: Tracker;
  workspaceManager: IWorkspaceManager;
  /** The orchestrator is still working on this ticket (running, retrying or blocked). */
  isTracked(issueId: string): boolean;
  /** Hold a ticket for the operator. */
  block(issue: NormalizedIssue, reason: string): Promise<void>;
  /** Merge (unless cancelled) and clean up a ticket that reached a terminal state. */
  finalize(issue: NormalizedIssue, state: string): Promise<void>;
  /** The ticket's factory run, if any, does not want it to move now. */
  suspended(issue: NormalizedIssue): boolean;
  autoAccept(issue: NormalizedIssue): boolean;
}

type PipelineTracker = Tracker & BoardReader & IssueWriter;

type CheckResult = {
  kind: 'checked';
  passed: boolean;
  report: string;
  base: string | null;
  /** A conflict was resolved, so earlier reviews no longer describe the code. */
  changed: boolean;
};
type ReviewResult = { kind: 'reviewed'; passed: boolean; report: string };
type ReleaseResult = { kind: 'released'; problem?: { title: string; detail: string } };

/** Records kept per ticket; enough for every step of the last several rounds. */
const MAX_RECORDS = 80;

/** Where a hand-written ticket states what "done" means. */
const DESCRIPTION_CRITERIA = /^#+\s*(acceptance criteria|definition of done|done when)\b.*$/im;

function omit<T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...value };
  for (const k of keys) delete copy[k];
  return copy;
}

/**
 * Takes a ticket from "the implementer says it is done" to merged and released. No agent judges its
 * own work, and Symphony itself runs the operator's commands.
 *
 * Every decision is made in {@link tick} from persisted records, on the orchestrator's serial queue.
 * Stages only add records. A restart therefore continues with whichever record is missing.
 */
export class TicketPipeline {
  readonly previews = new Previews();

  constructor(
    private readonly host: PipelineHost,
    private readonly stages: StageRunner,
  ) {}

  // ---- queries ----

  /** Why tickets cannot go through the pipeline here, or null. */
  unavailable(): string | null {
    const cfg = this.host.config();
    if (cfg.agent.backend !== 'claude-sdk') return 'the pipeline requires the claude-sdk backend';
    if (!this.tracker()) return 'the active tracker does not support the pipeline';
    const { review_state, active_states, terminal_states } = cfg.tracker;
    if (!review_state || active_states.includes(review_state))
      return 'the pipeline requires a tracker.review_state that is not an active state';
    if (!terminal_states.some((s) => !isCancelState(s)))
      return 'the pipeline requires a terminal state for completed work, such as Done';
    return null;
  }

  async overview(): Promise<PipelineOverview> {
    const cfg = this.host.config();
    const p = cfg.pipeline;
    return {
      unavailable: this.unavailable(),
      settings: {
        board_tickets: p.board_tickets,
        auto_accept: p.auto_accept,
        check_command: p.check_command ?? null,
        max_rework_rounds: p.max_rework_rounds,
        max_ticket_cost_usd: p.max_ticket_cost_usd ?? null,
        post_merge_check: p.post_merge_check,
        deploy_command: p.deploy_command ?? null,
        smoke_command: p.smoke_command ?? null,
        rollback_command: p.rollback_command ?? null,
        preview: p.preview ? { start: p.preview.start, url: p.preview.url } : null,
      },
      agents: pipelineAgents(cfg).map(agentInfo),
      live: this.stages.live(),
      metrics: metrics((await this.tracker()?.fetchAllIssues()) ?? []),
    };
  }

  // ---- what the orchestrator reports ----

  /** An implementer is about to start on this ticket: from now on its work is judged. */
  async enroll(issue: NormalizedIssue): Promise<void> {
    if (issue.pipeline || !this.governs(issue)) return;
    const pipeline = newPipeline();
    if (this.host.config().workspace.mode === 'single_dir') {
      const wm = this.host.workspaceManager;
      try {
        pipeline.since = (await wm.treeState((await wm.createForIssue(issue)).path)).head;
      } catch (e) {
        this.host.logger.warn({ issue_id: issue.id, error: String(e) }, 'cannot read HEAD');
      }
    }
    await this.save(issue.id, pipeline);
    issue.pipeline = pipeline;
  }

  /** The ticket's work is in the base branch: start what follows a merge. */
  async merged(issueId: string): Promise<void> {
    await this.previews.stop(issueId);
    const issue = await this.host.tracker.fetchIssueById(issueId);
    const p = issue?.pipeline;
    if (!p || p.mergedAt !== undefined) return;
    const at = this.iso();
    const merge = record('merge', p.round, at, at, {
      status: 'passed',
      report: p.passed ? 'Merged after every check passed.' : 'Accepted by the operator.',
    });
    await this.save(issueId, {
      ...append(p, merge),
      mergedAt: at,
      ...(this.releaseConfigured() ? {} : { releasedAt: at }),
    });
    this.host.wake();
  }

  /** Stop judging a ticket, because it is being closed or deleted. */
  async drop(issueId: string): Promise<void> {
    this.stages.abort((s) => s.issueId === issueId && !s.key.startsWith('release:'));
    await this.previews.stop(issueId);
  }

  // ---- operator actions ----

  /** Go on without one reviewer in this round, or end a release where it is. */
  skip(stageKey: string): boolean {
    const stage = this.stages.get(stageKey);
    if (!stage || !/^(review|release):/.test(stage.key)) return false;
    stage.skipped = true;
    stage.entry.abort.abort();
    return true;
  }

  async startPreview(issueId: string): Promise<PreviewResult> {
    const cfg = this.host.config().pipeline.preview;
    if (!cfg) return { ok: false, error: 'no pipeline.preview command is configured' };
    const issue = await this.host.tracker.fetchIssueById(issueId);
    if (!issue) return { ok: false, error: 'no such ticket' };
    if (this.host.config().tracker.terminal_states.includes(issue.state))
      return { ok: false, error: 'the ticket is closed, so its workspace is gone' };
    const ws = await this.host.workspaceManager.createForIssue(issue);
    return this.preview(issue, cfg, ws);
  }

  // ---- the level-triggered step ----

  async tick(all: NormalizedIssue[]): Promise<void> {
    const byId = new Map(all.map((i) => [i.id, i]));
    const { review_state: review, active_states, terminal_states } = this.host.config().tracker;
    // The operator accepted, moved or deleted a ticket that is still being judged.
    this.stages.abort(
      (s) =>
        /^(check|review):/.test(s.key) &&
        s.issueId !== null &&
        byId.get(s.issueId)?.state !== review,
    );
    const enabled = new Set(
      pipelineAgents(this.host.config()).flatMap((a) => (a.enabled ? [a.id] : [])),
    );
    this.stages.abort((s) => s.key.startsWith('review:') && !enabled.has(s.step));
    if (this.unavailable() !== null) return;
    const merged: NormalizedIssue[] = [];
    const ordered = [...all].sort(
      (a, b) =>
        (a.rank ?? Infinity) - (b.rank ?? Infinity) ||
        (a.createdAt ?? '').localeCompare(b.createdAt ?? ''),
    );
    for (const issue of ordered) {
      // A factory ticket is always judged, even if nobody saw its implementer start.
      const p =
        issue.pipeline ?? (issue.factory && issue.state === review ? newPipeline() : undefined);
      if (!p || !this.governs(issue)) continue;
      if (terminal_states.includes(issue.state)) {
        if (p.mergedAt !== undefined && p.releasedAt === undefined) merged.push(issue);
        continue;
      }
      if (active_states.includes(issue.state)) {
        // Whatever comes back from the implementer is new work, and needs new judgements.
        if (p.passed || p.records.some((r) => r.round === p.round)) {
          await this.previews.stop(issue.id);
          await this.save(issue.id, {
            ...omit(p, 'passed', 'mergedAt', 'releasedAt', 'covers'),
            round: p.round + 1,
          });
        }
        continue;
      }
      if (issue.state !== review || issue.held !== undefined || p.passed) continue;
      if (this.host.isTracked(issue.id) || this.host.suspended(issue)) continue;
      await this.advance(issue, p);
    }
    if (merged.length > 0) await this.release(merged);
  }

  /** Gate 1: check, then every reviewer that is switched on, then the verdict. */
  private async advance(issue: NormalizedIssue, p: IssuePipeline): Promise<void> {
    const cfg = this.host.config();
    const cap = cfg.pipeline.max_ticket_cost_usd;
    const spent = (issue.usage?.costUsd ?? 0) + p.costUsd;
    if (cap !== undefined && spent >= cap) {
      await this.sendBack(
        issue,
        `spent $${spent.toFixed(2)} of pipeline.max_ticket_cost_usd $${cap}`,
      );
      return;
    }
    if (!stepRecord(p, 'check')) {
      this.stages.start(
        this.stageSpec('check', 'check', issue, true),
        (s) => this.check(s, issue),
        (s, r) => this.onCheckExit(s, issue.id, r),
      );
      return;
    }
    const reviewers = pipelineAgents(cfg).filter((a) => a.phase === 'review' && a.enabled);
    const missing = reviewers.filter((a) => !stepRecord(p, a.id));
    for (const agent of missing)
      this.stages.start(
        this.stageSpec('review', agent.id, issue, agent.runsCode),
        (s) => this.review(s, issue, p, agent),
        (s, r) => this.onReviewExit(s, issue.id, r),
      );
    if (missing.length > 0 || this.stages.all().some((s) => s.issueId === issue.id)) return;

    const names = new Map(pipelineAgents(cfg).map((a) => [a.id, a.name]));
    const round = reviewers.map((a) => stepRecord(p, a.id)!);
    const report = (records: StageRecord[]): string =>
      records.map((r) => `### ${names.get(r.step) ?? r.step}\n\n${r.report}`).join('\n\n');
    const failed = round.filter((r) => r.status === 'failed');
    if (failed.length > 0) await this.reject(issue, p, report(failed));
    else await this.accept(issue, p, report(round));
  }

  private stageSpec(
    kind: 'check' | 'review' | 'release',
    step: string,
    issue: NormalizedIssue,
    exclusive: boolean,
  ) {
    return {
      key: kind === 'review' ? `review:${step}:${issue.id}` : `${kind}:${issue.id}`,
      step,
      subject: issue.id,
      issueId: issue.id,
      identifier: issue.identifier,
      exclusive,
    };
  }

  // ---- gate 1: the work of a stage (off the queue) ----

  /** Is there a commit that can be merged and passes the operator's command? */
  private async check(stage: Stage, issue: NormalizedIssue): Promise<CheckResult | StageEnd> {
    const cfg = this.host.config();
    const { pipeline, workspace } = cfg;
    const wm = this.host.workspaceManager;
    const { signal } = stage.entry.abort;
    const ws = await wm.createForIssue(issue);
    stage.entry.workspacePath = ws.path;
    const rejected = (report: string, base: string | null = null): CheckResult => ({
      kind: 'checked',
      passed: false,
      report,
      base,
      changed: false,
    });
    if (workspace.mode === 'worktree' && (await wm.treeState(ws.path)).changes !== '')
      return rejected(
        'Tracked files have uncommitted changes. Commit what belongs to the ticket and restore the rest.',
      );
    let update = await wm.updateFromBase(issue);
    let changed = false;
    const resolver = enabledAgent(cfg, 'merge_conflict');
    if (update.conflict && resolver && !signal.aborted) {
      stage.step = resolver.id;
      const end = await this.stages.runAgent(stage, {
        cwd: ws.path,
        access: 'write',
        systemPrompt: RESOLVER_SYSTEM_PROMPT,
        prompt: resolvePrompt(issue, update, resolver),
        agent: resolver,
      });
      if (end.kind !== 'ended') return end;
      stage.step = 'check';
      // Git decides whether it is resolved, not the agent.
      if ((await wm.treeState(ws.path)).changes === '') {
        update = await wm.updateFromBase(issue);
        changed = !update.conflict;
      }
    }
    if (update.conflict)
      return rejected(
        `The branch cannot be integrated: ${update.reason}. Run \`git merge ${update.base}\` on the ticket's branch, resolve every conflict so that both sides keep working, verify, and commit.`,
        update.base,
      );
    if (signal.aborted) return { kind: 'aborted' };

    const parts = [changed ? `Conflicts with \`${update.base}\` were resolved.` : 'Mergeable.'];
    const command = pipeline.check_command;
    if (command) {
      const before = await wm.treeState(ws.path);
      const r = await runCommand(command, {
        cwd: ws.path,
        timeoutMs: pipeline.check_timeout_ms,
        signal,
      });
      if (signal.aborted) return { kind: 'aborted' };
      // Formatters and package managers rewrite tracked files; only commits count.
      if ((await wm.treeState(ws.path)).changes !== before.changes)
        await wm.restore(ws, before.head);
      if (!r.passed) return rejected(`The check command failed.\n${r.detail}`, update.base);
      parts.push(`\`${command}\` passed.`);
    }
    return { kind: 'checked', passed: true, report: parts.join(' '), base: update.base, changed };
  }

  /** One independent judgement by an agent that did not write the code. */
  private async review(
    stage: Stage,
    issue: NormalizedIssue,
    p: IssuePipeline,
    agent: PipelineAgent,
  ): Promise<ReviewResult | StageEnd> {
    const { pipeline } = this.host.config();
    const wm = this.host.workspaceManager;
    const ws = await wm.createForIssue(issue);
    stage.entry.workspacePath = ws.path;
    const start = agent.runsCode ? await wm.treeState(ws.path) : null;
    const change = {
      base: p.base ?? null,
      ...(p.since !== undefined ? { since: p.since } : {}),
      ...(pipeline.check_command !== undefined ? { checked: pipeline.check_command } : {}),
    };

    const usesApp = pipeline.preview !== undefined && ['qa', 'accessibility'].includes(agent.id);
    const alreadyUp = this.previews.url(issue.id) !== null;
    let preview: string | undefined;
    if (usesApp) {
      const r = await this.preview(issue, pipeline.preview!, ws);
      preview = r.ok
        ? `The application is running from this checkout at ${r.url}.`
        : `The application should be running for you, but starting it failed. Find out whether this change is the reason. ${r.error}`;
    }

    let result: ReviewResult | undefined;
    let end: StageEnd | { kind: 'ended' };
    try {
      if (stage.entry.abort.signal.aborted) return { kind: 'aborted' };
      if (agent.id === 'verifier') {
        const criteria = acceptanceOf(issue);
        end = await this.stages.runAgent(stage, {
          cwd: ws.path,
          access: 'run',
          systemPrompt: VERIFIER_SYSTEM_PROMPT,
          prompt: verifyPrompt(issue, criteria, change, agent),
          agent,
          tool: {
            stage: 'verify',
            submit: async (v) => {
              const answer = judge(validateVerdict(v, criteria.length));
              if (answer.ok)
                result = {
                  kind: 'reviewed',
                  passed: verdictPasses(v),
                  report: verdictReport(v, criteria),
                };
              return answer;
            },
          },
        });
      } else
        end = await this.reviewSession(
          stage,
          ws,
          agent,
          reviewPrompt(issue, { ...change, ...(preview !== undefined ? { preview } : {}) }, agent),
          (r) => {
            result = { kind: 'reviewed', passed: reviewPasses(r), report: reviewReport(r) };
          },
        );
    } finally {
      if (usesApp && !alreadyUp) await this.previews.stop(issue.id);
    }
    if (start) {
      const now = await wm.treeState(ws.path);
      if (now.head !== start.head || now.changes !== start.changes) {
        await wm.restore(ws, start.head);
        return tainted(agent.name);
      }
    }
    return result ?? unsubmitted(end);
  }

  private reviewSession(
    stage: Stage,
    ws: Workspace,
    agent: PipelineAgent,
    prompt: string,
    onSubmit: (r: ReviewSubmission) => void,
  ): Promise<StageEnd | { kind: 'ended' }> {
    return this.stages.runAgent(stage, {
      cwd: ws.path,
      access: agent.runsCode ? 'run' : 'read',
      systemPrompt: reviewerSystemPrompt(agent),
      prompt,
      agent,
      tool: {
        stage: 'review',
        submit: async (r) => {
          const answer = judge(validateReview(r));
          if (answer.ok) onSubmit(r);
          return answer;
        },
      },
    });
  }

  private preview(
    issue: NormalizedIssue,
    cfg: NonNullable<ReturnType<StageHost['config']>['pipeline']['preview']>,
    ws: Workspace,
  ): Promise<PreviewResult> {
    return this.previews.start(issue.id, cfg, {
      cwd: ws.path,
      env: resolveAgentEnv(this.host.config()),
    });
  }

  // ---- gate 1: what a stage found (on the queue) ----

  private async onCheckExit(
    stage: Stage,
    issueId: string,
    result: CheckResult | StageEnd,
  ): Promise<void> {
    const found = await this.settle(stage, issueId, result);
    if (!found || result.kind !== 'checked') return;
    const { issue, p } = found;
    const next: IssuePipeline = {
      ...append(
        p,
        this.recordOf(stage, p.round, result.passed ? 'passed' : 'failed', result.report),
      ),
      base: result.base,
      failures: 0,
    };
    if (result.changed) {
      const reviewers = new Set(pipelineAgents(this.host.config()).map((a) => a.id));
      next.records = next.records.filter((r) => r.round !== p.round || !reviewers.has(r.step));
    }
    await this.save(issueId, next);
    if (!result.passed) await this.reject(issue, next, result.report);
  }

  private async onReviewExit(
    stage: Stage,
    issueId: string,
    result: ReviewResult | StageEnd,
  ): Promise<void> {
    const found = await this.settle(stage, issueId, result);
    if (!found) return;
    const { p } = found;
    if (stage.skipped)
      await this.save(
        issueId,
        append(p, this.recordOf(stage, p.round, 'skipped', 'Skipped by the operator.')),
      );
    else if (result.kind === 'reviewed')
      await this.save(issueId, {
        ...append(
          p,
          this.recordOf(stage, p.round, result.passed ? 'passed' : 'failed', result.report),
        ),
        failures: 0,
      });
  }

  /**
   * Book a finished stage's cost and deal with infrastructure failures. Returns the ticket as it is
   * now, or null when its state says the result is no longer wanted.
   */
  private async settle(
    stage: Stage,
    issueId: string,
    result: { kind: string },
  ): Promise<{ issue: NormalizedIssue; p: IssuePipeline } | null> {
    const issue = await this.host.tracker.fetchIssueById(issueId);
    if (!issue?.pipeline) return null;
    let p = issue.pipeline;
    const cost = stage.entry.tokens.costUsd;
    if (cost > 0) {
      p = { ...p, costUsd: p.costUsd + cost };
      await this.save(issueId, p);
    }
    // Moved by the operator while it was being judged: theirs to decide now.
    if (issue.state !== this.host.config().tracker.review_state) return null;
    if (result.kind === 'failed') {
      await this.onFailure(stage, issue, p, result as StageFailure);
      return null;
    }
    this.stages.clearBackOff(stage.key);
    return { issue, p };
  }

  private async onFailure(
    stage: Stage,
    issue: NormalizedIssue,
    p: IssuePipeline,
    failure: StageFailure,
  ): Promise<void> {
    const failures = p.failures + 1;
    if (failure.retryable && failures < MAX_STAGE_FAILURES) {
      this.stages.backOff(stage.key, failures);
      await this.save(issue.id, { ...p, failures });
      return;
    }
    this.stages.clearBackOff(stage.key);
    await this.save(issue.id, {
      ...append(p, this.recordOf(stage, p.round, 'error', failure.error)),
      failures: 0,
    });
    this.stages.abort((s) => s.issueId === issue.id);
    await this.sendBack(issue, `${stage.step} could not run: ${failure.error}`);
  }

  private async accept(issue: NormalizedIssue, p: IssuePipeline, summary: string): Promise<void> {
    const { tracker: cfg, workspace } = this.host.config();
    const wm = this.host.workspaceManager;
    if (!this.host.autoAccept(issue)) {
      await this.comment(issue, `✅ Passed every check. Accept it to merge.\n\n${summary}`);
      await this.save(issue.id, { ...p, passed: true });
      return;
    }
    if (workspace.mode === 'single_dir' || workspace.merge_on_accept) {
      // Another ticket was merged meanwhile. Each passed alone; check both together. This is also
      // where a conflict between them is resolved.
      if (!(await wm.containsBase(issue))) {
        await this.save(issue.id, {
          ...p,
          records: p.records.filter((r) => r.round !== p.round || r.step !== 'check'),
        });
        this.host.wake();
        return;
      }
      const merged = await wm.integrate(issue);
      if (merged.conflict) {
        await this.reject(
          issue,
          p,
          `The branch cannot be merged: ${merged.reason ?? 'merge conflict'}. Merge the base branch into the ticket's branch, resolve every conflict so that both sides keep working, verify, and commit.`,
        );
        return;
      }
    }
    await this.save(issue.id, { ...p, passed: true });
    const done = cfg.terminal_states.find((s) => !isCancelState(s))!;
    await this.comment(issue, `✅ Passed every check.\n\n${summary}`);
    await this.tracker()!.updateIssueState(issue.id, done);
    await this.host.finalize({ ...issue, state: done }, done);
  }

  private async reject(issue: NormalizedIssue, p: IssuePipeline, findings: string): Promise<void> {
    const max = this.host.config().pipeline.max_rework_rounds;
    const reworks = p.reworks + 1;
    await this.previews.stop(issue.id);
    await this.comment(issue, `❌ Attempt ${p.round} was sent back.\n\n${findings}`);
    await this.save(issue.id, { ...p, findings, reworks, failures: 0 });
    await this.sendBack(
      issue,
      reworks > max
        ? `still rejected after ${max} rework rounds; see the latest comment`
        : undefined,
    );
  }

  /** Return a ticket to the implementers, on hold when `hold` says why a human has to look first. */
  private async sendBack(issue: NormalizedIssue, hold: string | undefined): Promise<void> {
    const { in_progress_state: wip, active_states: active } = this.host.config().tracker;
    const state = wip && active.includes(wip) ? wip : active[0]!;
    // Hold before moving: an active ticket without a hold is dispatchable.
    if (hold !== undefined) await this.host.block({ ...issue, state }, hold);
    await this.tracker()!.updateIssueState(issue.id, state);
    this.host.wake();
  }

  // ---- gate 2: after the merge ----

  private releaseConfigured(): boolean {
    const cfg = this.host.config();
    const p = cfg.pipeline;
    return (
      (p.post_merge_check && p.check_command !== undefined) ||
      p.deploy_command !== undefined ||
      enabledAgent(cfg, 'merge_review') !== undefined ||
      enabledAgent(cfg, 'release_notes') !== undefined
    );
  }

  /** One release at a time, for everything merged so far: the merged result is what gets judged. */
  private async release(merged: NormalizedIssue[]): Promise<void> {
    if (this.stages.all().some((s) => s.key.startsWith('release:'))) return;
    const byTime = [...merged].sort((a, b) =>
      a.pipeline!.mergedAt!.localeCompare(b.pipeline!.mergedAt!),
    );
    const begun = byTime.find((i) => i.pipeline!.covers !== undefined && !this.host.suspended(i));
    let lead = begun;
    if (!lead) {
      const ready = byTime.filter((i) => !this.host.suspended(i));
      lead = ready.at(-1);
      if (!lead) return;
      const others = ready.slice(0, -1);
      lead.pipeline = { ...lead.pipeline!, covers: others.map((i) => i.identifier) };
      await this.save(lead.id, lead.pipeline);
      for (const i of others) await this.save(i.id, { ...i.pipeline!, releasedAt: this.iso() });
    }
    const target = lead;
    const covered = new Set(target.pipeline!.covers);
    const all = await this.tracker()!.fetchAllIssues();
    const issues = [...all.filter((i) => covered.has(i.identifier)), target];
    const spec = this.stageSpec('release', 'release', target, true);
    this.stages.start(
      // Its own checkout, but in single_dir still the one repo.
      { ...spec, subject: `release:${target.id}` },
      (s) => this.runRelease(s, target, issues),
      (s, r) => this.onReleaseExit(s, target.id, r),
    );
  }

  /** Each step is recorded as it finishes, so an interrupted release does not deploy twice. */
  private async runRelease(
    stage: Stage,
    lead: NormalizedIssue,
    issues: NormalizedIssue[],
  ): Promise<ReleaseResult | StageEnd> {
    const cfg = this.host.config();
    const { pipeline } = cfg;
    const wm = this.host.workspaceManager;
    const { signal } = stage.entry.abort;
    const key = `release-${lead.identifier}`;
    const ws = await wm.createReview(key);
    stage.entry.workspacePath = ws.path;

    let interrupted: StageEnd | undefined;
    let blocked: { step: string; report: string } | undefined;
    let problem: ReleaseResult['problem'];
    const step = async (
      name: string,
      work: () => Promise<{ status: StageStatus; report: string } | StageEnd>,
    ): Promise<boolean> => {
      if (interrupted) return false;
      let done = stepRecord(lead.pipeline!, name);
      if (!done) {
        stage.step = name;
        const startedAt = this.iso();
        const costBefore = stage.entry.tokens.costUsd;
        const r = await work();
        if (signal.aborted) interrupted = { kind: 'aborted' };
        else if (!('status' in r)) interrupted = r;
        if (interrupted) return false;
        done = record(name, lead.pipeline!.round, startedAt, this.iso(), {
          ...(r as { status: StageStatus; report: string }),
          costUsd: stage.entry.tokens.costUsd - costBefore,
        });
        await this.host.enqueue(() => this.addRecord(lead.id, done!));
      }
      const ok = done.status === 'passed' || done.status === 'skipped';
      if (!ok) blocked ??= { step: name, report: done.report };
      return ok;
    };
    const command = (name: string, line: string): Promise<boolean> =>
      step(name, async () => {
        const r = await runCommand(line, {
          cwd: ws.path,
          timeoutMs: pipeline.check_timeout_ms,
          signal,
        });
        return r.passed
          ? { status: 'passed', report: `\`${line}\` passed.` }
          : { status: 'failed', report: r.detail };
      });
    const agentStep = (agent: PipelineAgent): Promise<boolean> =>
      step(agent.id, async () => {
        let review: ReviewSubmission | undefined;
        const failure = agent.id === 'incident' ? blocked : undefined;
        const end = await this.reviewSession(
          stage,
          ws,
          agent,
          releasePrompt(issues, agent, failure),
          (r) => (review = r),
        );
        if (!review) return unsubmitted(end);
        const worst = review.findings.find((f) => f.severity === 'blocking');
        if (worst && agent.id !== 'release_notes') problem = worst;
        return {
          status: agent.id === 'merge_review' && !reviewPasses(review) ? 'failed' : 'passed',
          report: reviewReport(review),
        };
      });

    try {
      if (pipeline.post_merge_check && pipeline.check_command)
        await command('post_check', pipeline.check_command);
      const mergeReview = enabledAgent(cfg, 'merge_review');
      if (mergeReview && !blocked) await agentStep(mergeReview);
      if (pipeline.deploy_command) {
        const reason = blocked as { step: string } | undefined;
        if (reason)
          await step('deploy', async () => ({
            status: 'skipped',
            report: `Not deployed, because ${reason.step} failed.`,
          }));
        else {
          const live =
            (await command('deploy', pipeline.deploy_command)) &&
            (pipeline.smoke_command === undefined ||
              (await command('smoke', pipeline.smoke_command)));
          if (!live && pipeline.rollback_command && !interrupted)
            await command('rollback', pipeline.rollback_command);
        }
      }
      const failure = blocked as { step: string; report: string } | undefined;
      const incident = enabledAgent(cfg, 'incident');
      if (failure && failure.step !== 'merge_review' && incident) await agentStep(incident);
      const notes = enabledAgent(cfg, 'release_notes');
      if (!failure && notes) await agentStep(notes);
      if (interrupted) return interrupted;
      return {
        kind: 'released',
        ...(failure
          ? {
              problem: problem ?? {
                title: `${failure.step} failed after merging ${lead.identifier}`,
                detail: failure.report,
              },
            }
          : {}),
      };
    } finally {
      await wm.removeReview(key).catch(() => undefined);
    }
  }

  private async onReleaseExit(
    stage: Stage,
    issueId: string,
    result: ReleaseResult | StageEnd,
  ): Promise<void> {
    if (result.kind === 'aborted' && !stage.skipped) return;
    const issue = await this.host.tracker.fetchIssueById(issueId);
    const p = issue?.pipeline;
    if (!issue || !p) return;
    if (result.kind === 'aborted') {
      const stopped = this.recordOf(stage, p.round, 'error', 'Stopped by the operator.');
      await this.save(issueId, { ...append(p, stopped), releasedAt: this.iso() });
      return;
    }
    if (result.kind === 'failed') {
      const failures = p.failures + 1;
      const gaveUp = !result.retryable || failures >= MAX_STAGE_FAILURES;
      if (!gaveUp) this.stages.backOff(stage.key, failures);
      // With an `error` record the release goes on to what follows from it.
      await this.save(
        issueId,
        gaveUp
          ? {
              ...append(p, this.recordOf(stage, p.round, 'error', result.error)),
              failures: 0,
              ...(stage.step === 'release' ? { releasedAt: this.iso() } : {}),
            }
          : { ...p, failures },
      );
      return;
    }
    this.stages.clearBackOff(stage.key);
    const tracker = this.tracker()!;
    if (result.problem && supportsIssueCreation(tracker)) {
      const { backlog_state: backlog, active_states } = this.host.config().tracker;
      const created = await tracker.createIssue({
        title: result.problem.title,
        description: `${result.problem.detail}\n\nFound after merging ${[...(p.covers ?? []), issue.identifier].join(', ')}.`,
        labels: ['incident'],
        stateName: backlog || active_states[0]!,
      });
      await this.comment(issue, `⚠️ A problem after the merge was filed as ${created.identifier}.`);
    }
    await this.save(issueId, { ...p, releasedAt: this.iso(), failures: 0 });
  }

  // ---- helpers ----

  /** Whether the pipeline looks after this ticket. */
  private governs(issue: NormalizedIssue): boolean {
    return (
      this.unavailable() === null &&
      (issue.factory !== undefined || this.host.config().pipeline.board_tickets)
    );
  }

  private tracker(): (PipelineTracker & Partial<IssueCreator>) | null {
    const t = this.host.tracker;
    return supportsBoard(t) && supportsIssueWriter(t) ? t : null;
  }

  private async save(issueId: string, pipeline: IssuePipeline): Promise<void> {
    await this.tracker()!.updateIssue(issueId, { pipeline });
  }

  private async addRecord(issueId: string, r: StageRecord): Promise<void> {
    const p = (await this.host.tracker.fetchIssueById(issueId))?.pipeline;
    if (p) await this.save(issueId, { ...append(p, r), costUsd: p.costUsd + (r.costUsd ?? 0) });
  }

  private recordOf(stage: Stage, round: number, status: StageStatus, report: string): StageRecord {
    return record(
      // A conflict resolver is part of the check.
      stage.key.startsWith('check:') ? 'check' : stage.step,
      round,
      new Date(stage.entry.startedAt).toISOString(),
      this.iso(),
      { status, report, costUsd: stage.entry.tokens.costUsd },
    );
  }

  private async comment(issue: NormalizedIssue, body: string): Promise<void> {
    await this.tracker()!
      .addComment(issue.id, body)
      .catch((e: unknown) =>
        this.host.logger.warn({ issue_id: issue.id, error: String(e) }, 'comment failed'),
      );
  }

  private iso(): string {
    return new Date(this.host.now()).toISOString();
  }
}

function record(
  step: string,
  round: number,
  startedAt: string,
  endedAt: string,
  r: { status: StageStatus; report: string; costUsd?: number },
): StageRecord {
  const { costUsd, ...rest } = r;
  return { step, round, startedAt, endedAt, ...rest, ...(costUsd ? { costUsd } : {}) };
}

function append(p: IssuePipeline, r: StageRecord): IssuePipeline {
  return { ...p, records: [...p.records, r].slice(-MAX_RECORDS) };
}

/** What "done" means for a ticket: its own criteria if it states any, else the request itself. */
export function acceptanceOf(issue: NormalizedIssue): string[] {
  if (issue.factory) return issue.factory.acceptance;
  const text = issue.description ?? '';
  const heading = DESCRIPTION_CRITERIA.exec(text);
  if (heading) {
    const section = text.slice(heading.index + heading[0].length).split(/^#+\s/m)[0]!;
    const items = [...section.matchAll(/^\s*(?:[-*]|\d+[.)])\s+(?:\[[ x]\]\s*)?(.+)$/gim)].map(
      (m) => m[1]!.trim(),
    );
    if (items.length > 0) return items;
  }
  return ['Everything the ticket asks for is delivered and works.'];
}

function verdictReport(v: VerdictSubmission, criteria: string[]): string {
  return [
    v.summary.trim(),
    '',
    ...[...v.criteria]
      .sort((a, b) => a.criterion - b.criterion)
      .map(
        (c) =>
          `- ${c.met ? 'met' : '**not met**'}: ${criteria[c.criterion - 1]}\n  ${indent(c.evidence)}`,
      ),
    ...(v.blockingIssues.length > 0
      ? ['', 'Must be fixed:', ...v.blockingIssues.map((b) => `- ${b}`)]
      : []),
  ].join('\n');
}

function reviewReport(r: ReviewSubmission): string {
  const list = (severity: 'blocking' | 'advisory', title: string): string[] => {
    const found = r.findings.filter((f) => f.severity === severity);
    return found.length > 0
      ? ['', title, ...found.map((f) => `- **${f.title}**\n  ${indent(f.detail)}`)]
      : [];
  };
  return [
    r.summary.trim(),
    ...list('blocking', 'Must be fixed:'),
    ...list('advisory', 'Worth knowing (does not block):'),
  ].join('\n');
}

function indent(text: string): string {
  return text.trim().replaceAll('\n', '\n  ');
}

function metrics(issues: NormalizedIssue[]): PipelineMetrics {
  const seen = issues.filter((i) => i.pipeline !== undefined);
  const merged = seen.filter((i) => i.pipeline!.mergedAt !== undefined);
  const costs = merged
    .map((i) => (i.usage?.costUsd ?? 0) + i.pipeline!.costUsd)
    .filter((c) => c > 0);
  const rejections = new Map<string, number>();
  for (const i of seen)
    for (const r of i.pipeline!.records)
      if (r.status === 'failed') rejections.set(r.step, (rejections.get(r.step) ?? 0) + 1);
  return {
    merged: merged.length,
    firstPass: merged.filter((i) => i.pipeline!.reworks === 0).length,
    reworks: seen.reduce((n, i) => n + i.pipeline!.reworks, 0),
    avgCostUsd: costs.length > 0 ? costs.reduce((a, b) => a + b, 0) / costs.length : null,
    waiting: seen.filter(
      (i) =>
        i.pipeline!.mergedAt === undefined && (i.held !== undefined || i.pipeline!.passed === true),
    ).length,
    rejections: [...rejections]
      .map(([step, count]) => ({ step, count }))
      .sort((a, b) => b.count - a.count),
  };
}
