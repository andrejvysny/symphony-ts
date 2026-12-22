import { createHash, randomUUID } from 'node:crypto';
import { validateAudit, validateSpecPlan, type AuditSubmission } from '@symphony/agent-backends';
import {
  FACTORY_ACTIVE_STATUSES,
  type FactoryDetail,
  type FactoryPlan,
  type FactoryRun,
  type IssueFactory,
  type IssueUsage,
  type NormalizedIssue,
} from '@symphony/shared';
import {
  supportsBoard,
  supportsFactoryStore,
  supportsIssueCreation,
  supportsIssueWriter,
  type BoardReader,
  type FactoryStore,
  type IssueCreator,
  type IssueWriter,
  type Tracker,
} from '@symphony/tracker';
import { enabledAgent } from '../pipeline/agents.js';
import { runCommand, type CommandResult } from '../pipeline/command.js';
import {
  judge,
  MAX_STAGE_FAILURES,
  tainted,
  unsubmitted,
  type Stage,
  type StageEnd,
  type StageHost,
  type StageRunner,
} from '../pipeline/stages.js';
import {
  auditPrompt,
  AUDITOR_SYSTEM_PROMPT,
  SPEC_PLANNER_SYSTEM_PROMPT,
  specPlanPrompt,
} from '../prompt/factory-prompt.js';
import type { IWorkspaceManager } from '../workspace/manager.js';
import {
  dependencyOrder,
  isCancelState,
  requirementsInScope,
  ticketDescription,
} from './tickets.js';

/** What the controller needs from the orchestrator that owns it. */
export interface FactoryHost extends StageHost {
  tracker: Tracker;
  workspaceManager: IWorkspaceManager;
  /** The orchestrator is still working on this ticket (running, retrying or blocked). */
  isTracked(issueId: string): boolean;
  /** Merge (unless cancelled) and clean up a ticket that reached a terminal state. */
  finalize(issue: NormalizedIssue, state: string): Promise<void>;
  /** Why merging an accepted ticket failed, if it did. */
  mergeFailure(issueId: string): string | undefined;
}

type StageResult =
  | { kind: 'plan'; plan: FactoryPlan }
  | { kind: 'audit'; audit: AuditSubmission; gate: CommandResult | null }
  | StageEnd;

export type FactoryResult = { ok: true; run: FactoryRun } | { ok: false; error: string };

export type FactoryAction = 'approve' | 'pause' | 'resume' | 'cancel';

export interface StartFactoryInput {
  spec: string;
  specName: string;
  autoApprove?: boolean;
}

function omit<T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...value };
  for (const k of keys) delete copy[k];
  return copy;
}

type FactoryTracker = Tracker & FactoryStore & BoardReader & IssueWriter & IssueCreator;

/**
 * Drives a specification to integrated code. Its tickets are implemented by the ordinary orchestrator
 * and judged by the ordinary pipeline; this adds the planner that creates them and the auditor that
 * judges the whole against the specification.
 *
 * All decisions are made in {@link tick} (called from every poll) and in stage exits, both on the
 * orchestrator's serial queue. They depend only on persisted state, so a restart resumes a run by
 * starting whichever stage its status calls for.
 */
export class FactoryController {
  /** Write-through cache: this process is the store's only writer. */
  private readonly runs = new Map<string, FactoryRun>();
  private loaded = false;
  private loading: Promise<void> | undefined;
  /** Runs with a held ticket in single_dir, where everything after it would build on rejected work. */
  private readonly halted = new Set<string>();

  constructor(
    private readonly host: FactoryHost,
    private readonly stages: StageRunner,
  ) {}

  // ---- queries ----

  list(): FactoryRun[] {
    return [...this.runs.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  get(runId: string): FactoryRun | undefined {
    return this.runs.get(runId);
  }

  /** All runs, newest first, also before the first poll has loaded them. */
  async runsForDisplay(): Promise<FactoryRun[]> {
    await this.load();
    return this.list();
  }

  async detail(runId: string): Promise<FactoryDetail | null> {
    await this.load();
    const run = this.runs.get(runId);
    if (!run) return null;
    const issues = await this.issuesOf(runId);
    return {
      run,
      tickets: issues
        .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
        .map((i) => ({
          key: i.factory!.key,
          id: i.id,
          identifier: i.identifier,
          title: i.title,
          state: i.state,
          blockedBy: i.blockedBy.map((b) => b.identifier ?? b.id),
          reworkRounds: i.pipeline?.reworks ?? 0,
          verified: i.pipeline?.passed === true,
          held: i.held?.reason ?? null,
          costUsd: ticketCost(i),
        })),
      stages: this.stages.live(new Set([runId, ...issues.map((i) => i.id)])),
      costUsd: this.cost(run, issues),
      stuck: this.isStuck(run, issues),
    };
  }

  /** True when no open ticket can move without the operator: all are held, waiting or behind one. */
  private isStuck(run: FactoryRun, issues: NormalizedIssue[]): boolean {
    if (run.status !== 'running' || run.paused || run.attention === undefined) return false;
    if (this.halted.has(run.runId)) return true;
    if (this.stages.live(new Set([run.runId, ...issues.map((i) => i.id)])).length > 0) return false;
    const done = (i: NormalizedIssue): boolean =>
      this.host.config().tracker.terminal_states.includes(i.state) &&
      this.host.mergeFailure(i.id) === undefined;
    const byId = new Map(issues.map((i) => [i.id, i]));
    return !issues.some(
      (i) =>
        !this.host.config().tracker.terminal_states.includes(i.state) &&
        i.held === undefined &&
        i.pipeline?.passed !== true &&
        i.blockedBy.every((b) => !byId.has(b.id) || done(byId.get(b.id)!)),
    );
  }

  /** Whether a factory ticket may be implemented now. Tickets outside a run always may. */
  mayDispatch(issue: NormalizedIssue): boolean {
    if (!issue.factory) return true;
    if (!this.loaded) return false;
    const run = this.runs.get(issue.factory.runId);
    if (!run) return true; // its run was deleted: an ordinary ticket now
    if (run.paused || this.halted.has(run.runId)) return false;
    return run.status !== 'materializing' && run.status !== 'cancelled';
  }

  /** Whether a ticket's checks and reviews have to wait for its run. */
  suspends(issue: NormalizedIssue): boolean {
    if (!issue.factory) return false;
    if (!this.loaded) return true;
    const run = this.runs.get(issue.factory.runId);
    return run !== undefined && (run.paused !== undefined || run.status !== 'running');
  }

  // ---- operator actions ----

  unavailable(): string | null {
    const cfg = this.host.config();
    if (cfg.agent.backend !== 'claude-sdk') return 'the factory requires the claude-sdk backend';
    if (!this.tracker()) return 'the active tracker does not support factory runs';
    if (cfg.workspace.mode === 'worktree' && !cfg.workspace.merge_on_accept)
      return 'the factory requires workspace.merge_on_accept: tickets build on each other';
    const { review_state, backlog_state, active_states, terminal_states } = cfg.tracker;
    if (!review_state || active_states.includes(review_state))
      return 'the factory requires a tracker.review_state that is not an active state';
    if (!backlog_state || active_states.includes(backlog_state))
      return 'the factory requires a tracker.backlog_state that is not an active state';
    if (!terminal_states.some((s) => !isCancelState(s)))
      return 'the factory requires a terminal state for completed work, such as Done';
    return null;
  }

  async start(input: StartFactoryInput): Promise<FactoryResult> {
    return this.host.enqueue(async () => {
      const why = this.unavailable();
      if (why) return { ok: false, error: why };
      await this.load();
      const active = this.activeRun();
      if (active)
        return { ok: false, error: `factory run ${active.runId} (${active.specName}) is active` };
      const { factory } = this.host.config();
      if (input.spec.trim() === '') return { ok: false, error: 'the specification is empty' };
      if (input.spec.length > factory.max_spec_chars)
        return {
          ok: false,
          error: `the specification has ${input.spec.length} characters; factory.max_spec_chars is ${factory.max_spec_chars}`,
        };
      const stale = await this.host.workspaceManager.syncBase();
      if (stale) return { ok: false, error: stale };

      const runId = randomUUID();
      const at = this.iso();
      const run: FactoryRun = {
        runId,
        status: 'planning',
        specName: input.specName,
        specHash: createHash('sha256').update(input.spec).digest('hex'),
        specPath: await this.tracker()!.writeFactorySpec(runId, input.spec),
        autoApprove: input.autoApprove ?? factory.auto_approve,
        materialized: [],
        audits: [],
        gapRounds: 0,
        stageFailures: 0,
        createdAt: at,
        updatedAt: at,
      };
      await this.save(run);
      this.host.wake();
      return { ok: true, run };
    });
  }

  async approve(runId: string): Promise<FactoryResult> {
    return this.act(runId, (run) =>
      run.status === 'awaiting_approval'
        ? { ...run, status: 'materializing' }
        : `the run is ${run.status}, not awaiting approval`,
    );
  }

  /** Start nothing new; agents already at work finish. */
  async pause(runId: string): Promise<FactoryResult> {
    return this.act(runId, (run) =>
      FACTORY_ACTIVE_STATUSES.includes(run.status)
        ? { ...run, paused: { reason: 'paused by the operator', at: this.iso() } }
        : `the run is ${run.status}`,
    );
  }

  /** Continue a paused run, or give a failed / needs-attention run another go. */
  async resume(runId: string): Promise<FactoryResult> {
    return this.act(runId, (run) => {
      const { paused } = run;
      const rest = omit(run, 'paused', 'error', 'errorCategory', 'attention');
      if (FACTORY_ACTIVE_STATUSES.includes(run.status))
        return paused ? { ...rest, stageFailures: 0 } : 'the run is not paused';
      if (run.status !== 'failed' && run.status !== 'needs_attention')
        return `the run is ${run.status}`;
      const active = this.activeRun();
      if (active) return `factory run ${active.runId} (${active.specName}) is active`;
      // `running` leads to a fresh audit once no ticket is open, so it is right for both.
      return { ...rest, status: run.plan ? 'running' : 'planning', stageFailures: 0, gapRounds: 0 };
    });
  }

  /** Abandon a run: stop its agents and discard its open tickets. Merged work stays merged. */
  async cancel(runId: string): Promise<FactoryResult> {
    const result = await this.act(runId, (run) =>
      run.status === 'completed' || run.status === 'cancelled'
        ? `the run is ${run.status}`
        : { ...run, status: 'cancelled' },
    );
    if (!result.ok) return result;
    await this.host.enqueue(async () => {
      const { terminal_states: terminal } = this.host.config().tracker;
      const discard = terminal.find(isCancelState);
      const issues = await this.issuesOf(runId);
      const subjects = new Set([runId, ...issues.map((i) => i.id)]);
      this.stages.abort((s) => subjects.has(s.subject));
      if (discard === undefined) return; // the dispatch gate keeps them from running
      for (const issue of issues) {
        if (terminal.includes(issue.state)) continue;
        await this.tracker()!.updateIssueState(issue.id, discard);
        // Tracked tickets are stopped and finalized by the orchestrator's own reconciliation.
        if (!this.host.isTracked(issue.id)) await this.host.finalize(issue, discard);
      }
      this.host.wake();
    });
    return result;
  }

  // ---- the level-triggered step ----

  async tick(): Promise<void> {
    if (!this.tracker()) return;
    await this.load();
    const run = this.activeRun();
    if (!run || run.paused || this.unavailable() !== null) return;
    try {
      await this.step(run);
    } catch (e) {
      this.host.logger.warn({ run_id: run.runId, error: String(e) }, 'factory step failed');
    }
  }

  private async step(run: FactoryRun): Promise<void> {
    switch (run.status) {
      case 'planning':
        this.startStage(run, 'planner', (s) => this.plan(s, run));
        return;
      case 'awaiting_approval':
        if (run.autoApprove) await this.materialize(run);
        return;
      case 'materializing':
        await this.materialize(run);
        return;
      case 'running':
        await this.supervise(run);
        return;
      case 'auditing':
        if (enabledAgent(this.host.config(), 'auditor'))
          this.startStage(run, 'auditor', (s) => this.audit(s, run));
        else await this.complete(run);
        return;
      default:
        return;
    }
  }

  /** Turn planned tickets into real ones, blockers and ranks first, then release them. */
  private async materialize(run: FactoryRun): Promise<void> {
    const plan = run.plan;
    const tracker = this.tracker();
    if (!plan || !tracker) return;
    const cfg = this.host.config().tracker;
    const ordered = dependencyOrder(plan.tickets);
    const issues = new Map((await this.issuesOf(run.runId)).map((i) => [i.factory!.key, i]));
    let current: FactoryRun = { ...run, status: 'materializing' };
    for (const t of ordered) {
      if (current.materialized.includes(t.key)) continue;
      // Present without a record means a crash between the two writes.
      if (!issues.has(t.key)) {
        const factory: IssueFactory = {
          runId: run.runId,
          key: t.key,
          acceptance: t.acceptance,
          requirementIds: t.requirementIds,
          specPath: run.specPath,
        };
        const issue = await tracker.createIssue({
          title: t.title,
          description: ticketDescription(t, plan),
          complexity: t.complexity,
          factory,
          stateName: cfg.backlog_state,
        });
        issues.set(t.key, issue);
      }
      current = { ...current, materialized: [...current.materialized, t.key] };
      await this.save(current);
    }
    const entry = cfg.active_states[0]!;
    for (const [rank, t] of ordered.entries()) {
      const issue = issues.get(t.key);
      if (issue?.state !== cfg.backlog_state) continue; // released by an earlier pass
      const blockedBy = t.blockedBy
        .map((k) => issues.get(k))
        .filter((b): b is NormalizedIssue => b !== undefined)
        .map((b) => ({ id: b.id, identifier: b.identifier, state: b.state }));
      await tracker.updateIssue(issue.id, { rank, blockedBy });
      await tracker.updateIssueState(issue.id, entry);
    }
    await this.save({ ...current, status: 'running' });
    this.host.logger.info(
      { run_id: run.runId, tickets: ordered.length },
      'factory tickets released',
    );
  }

  /** Enforce the budget, surface what is stuck, and notice completion. */
  private async supervise(run: FactoryRun): Promise<void> {
    const { tracker: cfg, factory, workspace } = this.host.config();
    const issues = await this.issuesOf(run.runId);

    const spent = this.cost(run, issues);
    if (factory.max_total_cost_usd !== undefined && spent >= factory.max_total_cost_usd) {
      await this.save({
        ...run,
        paused: {
          reason: `spent $${spent.toFixed(2)} of factory.max_total_cost_usd $${factory.max_total_cost_usd}; raise it to resume`,
          at: this.iso(),
        },
      });
      return;
    }

    const open = issues.filter((i) => !cfg.terminal_states.includes(i.state));
    const attention: string[] = [];
    let held = false;
    for (const i of open) {
      if (i.held !== undefined) {
        held = true;
        attention.push(`${i.identifier} is ${i.held.kind}: ${i.held.reason}`);
      } else if (i.pipeline?.passed && i.state === cfg.review_state)
        attention.push(`${i.identifier} passed every check and waits for your accept`);
    }
    const unmerged = issues.filter((i) => this.host.mergeFailure(i.id) !== undefined);
    for (const i of unmerged)
      attention.push(`${i.identifier} is not merged: ${this.host.mergeFailure(i.id)}`);
    if (held && workspace.mode === 'single_dir') this.halted.add(run.runId);
    else this.halted.delete(run.runId);
    const text = attention.join('\n');
    if (text !== (run.attention ?? '')) {
      const rest = omit(run, 'attention');
      await this.save(text ? { ...rest, attention: text } : rest);
    }

    // What follows a merge can still file problems, and the auditor should see its outcome.
    const releasing = issues.some(
      (i) => i.pipeline?.mergedAt !== undefined && i.pipeline.releasedAt === undefined,
    );
    if (open.length === 0 && unmerged.length === 0 && !releasing) {
      const latest = this.runs.get(run.runId) ?? run;
      await this.save({ ...latest, status: 'auditing', stageFailures: 0 });
      this.host.wake();
    }
  }

  // ---- stages ----

  private startStage(
    run: FactoryRun,
    agent: 'planner' | 'auditor',
    work: (stage: Stage) => Promise<StageResult>,
  ): void {
    this.stages.start(
      {
        key: `factory:${agent}:${run.runId}`,
        step: agent,
        subject: run.runId,
        issueId: null,
        identifier: run.specName,
        exclusive: true,
      },
      work,
      (s, r) => this.onStageExit(s, run.runId, r),
    );
  }

  private async plan(stage: Stage, run: FactoryRun): Promise<StageResult> {
    const { factory } = this.host.config();
    const agent = enabledAgent(this.host.config(), 'planner')!;
    const spec = await this.spec(run);
    const key = `factory-${run.runId.slice(0, 8)}-plan`;
    const ws = await this.host.workspaceManager.createReview(key);
    try {
      let plan: FactoryPlan | undefined;
      const end = await this.stages.runAgent(stage, {
        cwd: ws.path,
        access: 'read',
        agent,
        systemPrompt: SPEC_PLANNER_SYSTEM_PROMPT,
        prompt: withInstructions(
          specPlanPrompt(spec, run.specName, factory.max_tickets),
          agent.instructions,
        ),
        tool: {
          stage: 'plan',
          submit: async (p) => {
            const answer = judge(validateSpecPlan(p, factory.max_tickets));
            if (answer.ok) plan = p;
            return answer;
          },
        },
      });
      return plan ? { kind: 'plan', plan } : unsubmitted(end);
    } finally {
      await this.host.workspaceManager.removeReview(key).catch(() => undefined);
    }
  }

  private async audit(stage: Stage, run: FactoryRun): Promise<StageResult> {
    const { factory, pipeline } = this.host.config();
    const agent = enabledAgent(this.host.config(), 'auditor')!;
    const wm = this.host.workspaceManager;
    const plan = run.plan!;
    const requirements = requirementsInScope(plan, await this.issuesOf(run.runId));
    const spec = await this.spec(run);
    const key = `factory-${run.runId.slice(0, 8)}-audit`;
    const ws = await wm.createReview(key);
    stage.entry.workspacePath = ws.path;
    try {
      const { signal } = stage.entry.abort;
      const gate = pipeline.check_command
        ? await runCommand(pipeline.check_command, {
            cwd: ws.path,
            timeoutMs: pipeline.check_timeout_ms,
            signal,
          })
        : null;
      if (signal.aborted) return { kind: 'aborted' };
      const before = await wm.treeState(ws.path);
      let audit: AuditSubmission | undefined;
      const end = await this.stages.runAgent(stage, {
        cwd: ws.path,
        access: 'run',
        agent,
        systemPrompt: AUDITOR_SYSTEM_PROMPT,
        prompt: withInstructions(
          auditPrompt(plan, {
            spec,
            requirements,
            gate: gate ? { command: pipeline.check_command!, ...gate } : null,
            maxTickets: factory.max_tickets,
          }),
          agent.instructions,
        ),
        tool: {
          stage: 'audit',
          submit: async (a) => {
            const answer = judge(
              validateAudit(a, {
                requirementIds: requirements.map((r) => r.id),
                existingKeys: plan.tickets.map((t) => t.key),
                gateFailed: gate !== null && !gate.passed,
                maxTickets: factory.max_tickets,
              }),
            );
            if (answer.ok) audit = a;
            return answer;
          },
        },
      });
      const after = await wm.treeState(ws.path);
      if (after.head !== before.head || after.changes !== before.changes) return tainted('auditor');
      return audit ? { kind: 'audit', audit, gate } : unsubmitted(end);
    } finally {
      await wm.removeReview(key).catch(() => undefined);
    }
  }

  // ---- stage results (on the queue) ----

  private async onStageExit(stage: Stage, runId: string, result: StageResult): Promise<void> {
    const run = await this.addUsage(stage, runId);
    if (!run || result.kind === 'aborted' || !FACTORY_ACTIVE_STATUSES.includes(run.status)) return;
    if (result.kind === 'failed') {
      const failures = run.stageFailures + 1;
      const gaveUp = !result.retryable || failures >= MAX_STAGE_FAILURES;
      this.stages.backOff(stage.key, failures);
      await this.save({
        ...run,
        stageFailures: failures,
        ...(gaveUp
          ? {
              status: 'failed',
              error: `${stage.step} failed: ${result.error}`,
              ...(result.category !== undefined ? { errorCategory: result.category } : {}),
            }
          : {}),
      });
      if (gaveUp) this.stages.clearBackOff(stage.key);
      return;
    }
    this.stages.clearBackOff(stage.key);
    if (result.kind === 'plan')
      await this.save({
        ...run,
        plan: result.plan,
        stageFailures: 0,
        status: run.autoApprove ? 'materializing' : 'awaiting_approval',
      });
    else if (result.kind === 'audit') await this.onAudit(run, result.audit, result.gate);
  }

  private async onAudit(
    run: FactoryRun,
    audit: AuditSubmission,
    gate: CommandResult | null,
  ): Promise<void> {
    const { factory } = this.host.config();
    const audited: FactoryRun = {
      ...run,
      stageFailures: 0,
      audits: [
        ...run.audits,
        {
          round: run.audits.length + 1,
          at: this.iso(),
          gatePassed: gate ? gate.passed : null,
          requirements: audit.requirements,
          summary: audit.summary,
        },
      ],
    };
    const gaps = audit.requirements.filter((r) => r.status !== 'met').map((r) => r.requirementId);
    if (gate && !gate.passed) gaps.push('the verification command');
    if (gaps.length === 0) {
      await this.complete(audited);
      return;
    }
    if (run.gapRounds >= factory.max_audit_rounds) {
      await this.save({
        ...audited,
        status: 'needs_attention',
        attention: `not delivered after ${run.gapRounds} gap rounds: ${gaps.join(', ')}`,
      });
      return;
    }
    await this.save({
      ...audited,
      status: 'materializing',
      gapRounds: run.gapRounds + 1,
      plan: { ...run.plan!, tickets: [...run.plan!.tickets, ...audit.followUps] },
    });
  }

  private async complete(run: FactoryRun): Promise<void> {
    const { branch_prefix: prefix } = this.host.config().workspace;
    let delivery: Partial<FactoryRun> = {};
    try {
      const delivered = await this.host.workspaceManager.deliver(
        `${prefix}factory-${run.runId.slice(0, 8)}`,
      );
      if (delivered !== null) delivery = { deliveredBranch: delivered };
    } catch (e) {
      delivery = {
        attention: `the work is complete but could not be delivered to the source repository: ${(e as Error).message}`,
      };
    }
    await this.save({ ...run, status: 'completed', ...delivery });
    this.host.logger.info({ run_id: run.runId }, 'factory run completed');
  }

  // ---- helpers ----

  private tracker(): FactoryTracker | null {
    const t = this.host.tracker;
    return supportsFactoryStore(t) &&
      supportsBoard(t) &&
      supportsIssueWriter(t) &&
      supportsIssueCreation(t)
      ? t
      : null;
  }

  /** Read the store once; shared, so a late second read cannot undo a save made in between. */
  private load(): Promise<void> {
    this.loading ??= (async () => {
      const tracker = this.tracker();
      if (tracker) for (const run of await tracker.listFactories()) this.runs.set(run.runId, run);
      this.loaded = true;
    })().catch((e: unknown) => {
      this.loading = undefined;
      throw e;
    });
    return this.loading;
  }

  private activeRun(): FactoryRun | undefined {
    return [...this.runs.values()].find((r) => FACTORY_ACTIVE_STATUSES.includes(r.status));
  }

  private async save(run: FactoryRun): Promise<FactoryRun> {
    const next = { ...run, updatedAt: this.iso() };
    await this.tracker()!.updateFactory(run.runId, () => next);
    this.runs.set(run.runId, next);
    return next;
  }

  private act(runId: string, fn: (run: FactoryRun) => FactoryRun | string): Promise<FactoryResult> {
    return this.host.enqueue(async () => {
      await this.load();
      const run = this.runs.get(runId);
      if (!run) return { ok: false, error: `no factory run ${runId}` };
      const next = fn(run);
      if (typeof next === 'string') return { ok: false, error: next };
      const saved = await this.save(next);
      this.host.wake();
      return { ok: true, run: saved };
    });
  }

  private async issuesOf(runId: string): Promise<NormalizedIssue[]> {
    const all = await this.tracker()!.fetchAllIssues();
    return all.filter((i) => i.factory?.runId === runId);
  }

  private async spec(run: FactoryRun): Promise<string> {
    const spec = await this.tracker()!.readFactorySpec(run.runId);
    if (spec === null) throw new Error('the specification snapshot is missing');
    return spec;
  }

  private cost(run: FactoryRun, issues: NormalizedIssue[]): number {
    return issues.reduce((sum, i) => sum + ticketCost(i), run.usage?.costUsd ?? 0);
  }

  /** Fold a finished stage's spend into its run. Returns the updated run. */
  private async addUsage(stage: Stage, runId: string): Promise<FactoryRun | undefined> {
    const run = this.runs.get(runId);
    const t = stage.entry.tokens;
    if (!run || (t.totalTokens === 0 && t.costUsd === 0)) return run;
    const u = run.usage;
    const usage: IssueUsage = {
      inputTokens: (u?.inputTokens ?? 0) + t.inputTokens,
      outputTokens: (u?.outputTokens ?? 0) + t.outputTokens,
      totalTokens: (u?.totalTokens ?? 0) + t.totalTokens,
      cacheReadTokens: (u?.cacheReadTokens ?? 0) + t.cacheReadTokens,
      cacheCreationTokens: (u?.cacheCreationTokens ?? 0) + t.cacheCreationTokens,
      costUsd: (u?.costUsd ?? 0) + t.costUsd,
      updatedAt: this.iso(),
    };
    return this.save({ ...run, usage });
  }

  private iso(): string {
    return new Date(this.host.now()).toISOString();
  }
}

/** What a ticket has cost so far: its implementer and everyone who judged it. */
function ticketCost(i: NormalizedIssue): number {
  return (i.usage?.costUsd ?? 0) + (i.pipeline?.costUsd ?? 0);
}

function withInstructions(prompt: string, instructions: string | undefined): string {
  return instructions === undefined
    ? prompt
    : `${prompt}\n\nInstructions from the operator:\n${instructions}`;
}
