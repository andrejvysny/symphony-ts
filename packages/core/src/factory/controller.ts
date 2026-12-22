import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  buildFactorySdkMcpServer,
  validateAudit,
  validateSpecPlan,
  validateVerdict,
  verdictPasses,
  type AgentEvent,
  type AuditSubmission,
  type CodingAgentBackend,
  type FactoryToolDeps,
  type RunOptions,
  type RunResult,
  type VerdictSubmission,
} from '@symphony/agent-backends';
import {
  FACTORY_ACTIVE_STATUSES,
  type ErrorCategory,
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
import { resolveAgentEnv } from '../config/agent-env.js';
import type { SymphonyConfig } from '../config/resolve.js';
import type { SlotLease } from '../host/slot-pool.js';
import type { Logger } from '../observability/logger.js';
import { retryDelay } from '../orchestrator/dispatch.js';
import { newRunningEntry, type RunningEntry } from '../orchestrator/state.js';
import { redactSecrets } from '../orchestrator/worker.js';
import {
  auditPrompt,
  AUDITOR_SYSTEM_PROMPT,
  SPEC_PLANNER_SYSTEM_PROMPT,
  specPlanPrompt,
  VERIFIER_SYSTEM_PROMPT,
  verifyPrompt,
} from '../prompt/factory-prompt.js';
import type { IWorkspaceManager } from '../workspace/manager.js';
import { runGate, type GateResult } from './gate.js';
import {
  dependencyOrder,
  isCancelState,
  requirementsInScope,
  ticketDescription,
} from './tickets.js';

/** What the controller needs from the orchestrator that owns it. */
export interface FactoryHost {
  tracker: Tracker;
  backend: CodingAgentBackend;
  workspaceManager: IWorkspaceManager;
  logger: Logger;
  now(): number;
  config(): SymphonyConfig;
  /** Run on the orchestrator's serial mutation queue. */
  enqueue<T>(fn: () => Promise<T>): Promise<T>;
  /** Poll again as soon as possible. */
  wake(): void;
  acquireSlot(): SlotLease | null;
  onAgentEvent(entry: RunningEntry, ev: AgentEvent): void;
  waitForUsageReset(retryAt: number): void;
  /** The orchestrator is still working on this ticket (running, retrying or blocked). */
  isTracked(issueId: string): boolean;
  /** Hold a ticket for the operator. */
  block(issue: NormalizedIssue, reason: string): Promise<void>;
  /** Merge (unless cancelled) and clean up a ticket that reached a terminal state. */
  finalize(issue: NormalizedIssue, state: string): Promise<void>;
  /** Why merging an accepted ticket failed, if it did. */
  mergeFailure(issueId: string): string | undefined;
}

type StageKind = 'plan' | 'verify' | 'audit';

interface Stage {
  key: string;
  kind: StageKind;
  runId: string;
  issueId?: string;
  /** Reuses the ticket runs' event buffer, live log and token accounting. */
  entry: RunningEntry;
  /** The stage's tool executor (exposed for tests, which have no MCP client). */
  tool?: FactoryToolDeps;
}

interface StageFailure {
  kind: 'failed';
  error: string;
  retryable: boolean;
  category?: ErrorCategory;
  retryAt?: number;
}

type StageResult =
  | { kind: 'plan'; plan: FactoryPlan }
  | { kind: 'accepted'; summary: string }
  | { kind: 'rejected'; findings: string }
  | { kind: 'audit'; audit: AuditSubmission; gate: GateResult | null }
  | { kind: 'aborted' }
  | StageFailure;

export type FactoryResult = { ok: true; run: FactoryRun } | { ok: false; error: string };

export type FactoryAction = 'approve' | 'pause' | 'resume' | 'cancel';

export interface StartFactoryInput {
  spec: string;
  specName: string;
  autoApprove?: boolean;
}

/** Infrastructure failures in a row before a stage gives up (a rejected ticket is not a failure). */
const MAX_STAGE_FAILURES = 3;

/** Tools a judge has no use for: it reports, and nobody is there to answer it. */
const JUDGE_DISALLOWED = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'AskUserQuestion'];

function omit<T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...value };
  for (const k of keys) delete copy[k];
  return copy;
}

type FactoryTracker = Tracker & FactoryStore & BoardReader & IssueWriter & IssueCreator;

/**
 * Drives a specification to verified, integrated code. Tickets run through the ordinary orchestrator;
 * this adds what surrounds them: the planner that creates them, the independent verifier between
 * "agent says done" and "merged", and the auditor that judges the whole against the specification.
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
  private stopped = false;
  private readonly stages = new Map<string, Stage>();
  /** Stage key → earliest next start after a failure. */
  private readonly notBefore = new Map<string, number>();
  /** Tickets judged good whose base moved since: they need the gate again, not another judge. */
  private readonly regate = new Map<string, string>();
  /** The last tick had a stage to start but no slot for it. */
  private starved = false;
  /** Runs with a held ticket in single_dir, where everything after it would build on rejected work. */
  private readonly halted = new Set<string>();

  constructor(private readonly host: FactoryHost) {}

  // ---- queries ----

  list(): FactoryRun[] {
    return [...this.runs.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  get(runId: string): FactoryRun | undefined {
    return this.runs.get(runId);
  }

  stageCount(): number {
    return this.stages.size;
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
          reworkRounds: i.factory!.reworkRounds,
          verified: i.factory!.verified === true,
          held: i.held?.reason ?? null,
          costUsd: i.usage?.costUsd ?? 0,
        })),
      stages: [...this.stages.values()]
        .filter((s) => s.runId === runId)
        .map((s) => ({
          key: s.key,
          kind: s.kind,
          ...(s.issueId !== undefined ? { issueId: s.issueId } : {}),
        })),
      costUsd: this.cost(run, issues),
      stuck: this.isStuck(run, issues),
    };
  }

  /** True when no open ticket can move without the operator: all are held, waiting or behind one. */
  private isStuck(run: FactoryRun, issues: NormalizedIssue[]): boolean {
    if (run.status !== 'running' || run.paused || run.attention === undefined) return false;
    if (this.halted.has(run.runId)) return true;
    if ([...this.stages.values()].some((s) => s.runId === run.runId)) return false;
    const done = (i: NormalizedIssue): boolean =>
      this.host.config().tracker.terminal_states.includes(i.state) &&
      this.host.mergeFailure(i.id) === undefined;
    const byId = new Map(issues.map((i) => [i.id, i]));
    return !issues.some(
      (i) =>
        !this.host.config().tracker.terminal_states.includes(i.state) &&
        i.held === undefined &&
        i.factory!.verified !== true &&
        i.blockedBy.every((b) => !byId.has(b.id) || done(byId.get(b.id)!)),
    );
  }

  stageEntry(key: string): RunningEntry | undefined {
    return this.stages.get(key)?.entry;
  }

  stageToolForTest(key: string): FactoryToolDeps | undefined {
    return this.stages.get(key)?.tool;
  }

  /** single_dir: implementations must keep out of the shared checkout. */
  needsRepo(): boolean {
    return this.stages.size > 0 || this.starved;
  }

  wantsSlot(): boolean {
    return this.starved;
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
      for (const s of this.stages.values()) if (s.runId === runId) s.entry.abort.abort();
      const { terminal_states: terminal } = this.host.config().tracker;
      const discard = terminal.find(isCancelState);
      if (discard === undefined) return; // the dispatch gate keeps them from running
      for (const issue of await this.issuesOf(runId)) {
        if (terminal.includes(issue.state)) continue;
        await this.tracker()!.updateIssueState(issue.id, discard);
        // Tracked tickets are stopped and finalized by the orchestrator's own reconciliation.
        if (!this.host.isTracked(issue.id)) await this.host.finalize(issue, discard);
      }
      this.host.wake();
    });
    return result;
  }

  /** Abort live stages for shutdown; the persisted status restarts them next time. */
  stop(): void {
    this.stopped = true;
    for (const s of this.stages.values()) s.entry.abort.abort();
  }

  // ---- the level-triggered step ----

  async tick(): Promise<void> {
    if (!this.tracker()) return;
    await this.load();
    this.starved = false;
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
        this.startStage(run, 'plan', undefined, (s) => this.plan(s, run));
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
        this.startStage(run, 'audit', undefined, (s) => this.audit(s, run));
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
          reworkRounds: 0,
          verifyFailures: 0,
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

  /** Verify parked tickets, enforce the budget, surface what is stuck, and notice completion. */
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
      // Sent back by the operator after it had passed: whatever comes next needs a new verdict.
      if (i.factory!.verified && cfg.active_states.includes(i.state)) {
        await this.patchFactory(i, omit(i.factory!, 'verified'));
      }
      if (i.held !== undefined) {
        held = true;
        attention.push(`${i.identifier} is ${i.held.kind}: ${i.held.reason}`);
      } else if (i.factory!.verified && i.state === cfg.review_state)
        attention.push(`${i.identifier} is verified and waits for your accept`);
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

    if (open.length === 0 && unmerged.length === 0) {
      const latest = this.runs.get(run.runId) ?? run;
      await this.save({ ...latest, status: 'auditing', stageFailures: 0 });
      this.host.wake();
      return;
    }
    const byRank = [...open].sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
    for (const issue of byRank) {
      if (issue.state !== cfg.review_state || issue.held !== undefined) continue;
      if (issue.factory!.verified || this.host.isTracked(issue.id)) continue;
      const passed = this.regate.get(issue.id);
      this.startStage(run, 'verify', issue, (s) => this.verify(s, issue, passed));
    }
  }

  // ---- stages ----

  private startStage(
    run: FactoryRun,
    kind: StageKind,
    issue: NormalizedIssue | undefined,
    work: (stage: Stage) => Promise<StageResult>,
  ): void {
    const key = `factory:${kind}:${issue?.id ?? run.runId}`;
    if (this.stages.has(key) || (this.notBefore.get(key) ?? 0) > this.host.now()) return;
    const singleDir = this.host.config().workspace.mode === 'single_dir';
    const lease = singleDir && this.stages.size > 0 ? null : this.host.acquireSlot();
    if (!lease) {
      this.starved = true;
      return;
    }
    const name = issue ? `${kind}:${issue.identifier}` : `${kind}:${run.runId.slice(0, 8)}`;
    // A synthetic ticket: live logs and accounting are keyed by the stage, not by the real ticket.
    const entry = newRunningEntry(
      {
        id: key,
        identifier: name,
        title: `${kind} ${issue?.title ?? run.specName}`,
        description: null,
        priority: null,
        state: kind,
        branchName: null,
        url: null,
        labels: [],
        blockedBy: [],
        createdAt: null,
        updatedAt: null,
      },
      0,
      this.host.now(),
    );
    entry.lease = lease;
    lease.claim();
    const stage: Stage = {
      key,
      kind,
      runId: run.runId,
      entry,
      ...(issue ? { issueId: issue.id } : {}),
    };
    this.stages.set(key, stage);
    this.host.logger.info({ run_id: run.runId, stage: name }, 'factory stage started');
    void work(stage)
      .catch(
        (e: unknown): StageResult => ({
          kind: 'failed',
          error: e instanceof Error ? e.message : String(e),
          retryable: true,
        }),
      )
      .then((result) => this.host.enqueue(() => this.onStageExit(stage, result)))
      .catch((e: unknown) =>
        this.host.logger.error({ stage: name, error: String(e) }, 'factory stage exit failed'),
      );
  }

  private async plan(stage: Stage, run: FactoryRun): Promise<StageResult> {
    const { factory } = this.host.config();
    const spec = await this.spec(run);
    const key = `factory-${run.runId.slice(0, 8)}-plan`;
    const ws = await this.host.workspaceManager.createReview(key);
    try {
      let plan: FactoryPlan | undefined;
      const failure = await this.runAgent(stage, {
        cwd: ws.path,
        permissionMode: 'plan',
        systemPrompt: SPEC_PLANNER_SYSTEM_PROMPT,
        prompt: specPlanPrompt(spec, run.specName, factory.max_tickets),
        tool: {
          stage: 'plan',
          submit: async (p) => {
            const answer = judge(validateSpecPlan(p, factory.max_tickets));
            if (answer.ok) plan = p;
            return answer;
          },
        },
      });
      return plan ? { kind: 'plan', plan } : failure;
    } finally {
      await this.host.workspaceManager.removeReview(key).catch(() => undefined);
    }
  }

  /**
   * Decide whether a parked ticket may be merged: committed, mergeable, passing the gate, and
   * confirmed by an agent that did not write it. `passed` skips that last step (see {@link regate}).
   */
  private async verify(
    stage: Stage,
    issue: NormalizedIssue,
    passed: string | undefined,
  ): Promise<StageResult> {
    const { factory, workspace, agent } = this.host.config();
    const wm = this.host.workspaceManager;
    const { signal } = stage.entry.abort;
    const ws = await wm.createForIssue(issue);
    stage.entry.workspacePath = ws.path;
    if (workspace.mode === 'worktree' && (await wm.treeState(ws.path)).changes !== '')
      return {
        kind: 'rejected',
        findings: 'Tracked files have uncommitted changes. Commit what belongs to the ticket.',
      };
    const update = await wm.updateFromBase(issue);
    if (update.conflict)
      return {
        kind: 'rejected',
        findings: `The branch cannot be integrated: ${update.reason}. Run \`git merge ${update.base}\` on the ticket's branch, resolve every conflict so that both sides keep working, verify, and commit.`,
      };
    if (signal.aborted) return { kind: 'aborted' };

    const before = await wm.treeState(ws.path);
    if (factory.verify_command) {
      const gate = await runGate(factory.verify_command, {
        cwd: ws.path,
        timeoutMs: factory.verify_timeout_ms,
        signal,
      });
      if (signal.aborted) return { kind: 'aborted' };
      // Formatters and package managers rewrite tracked files; only commits count.
      if ((await wm.treeState(ws.path)).changes !== before.changes)
        await wm.restore(ws, before.head);
      if (!gate.passed)
        return { kind: 'rejected', findings: `The verification command failed.\n${gate.detail}` };
    }
    if (passed !== undefined) return { kind: 'accepted', summary: passed };

    const start = await wm.treeState(ws.path);
    const criteria = issue.factory!.acceptance;
    let verdict: VerdictSubmission | undefined;
    const failure = await this.runAgent(stage, {
      cwd: ws.path,
      permissionMode: agent.permission_mode,
      systemPrompt: VERIFIER_SYSTEM_PROMPT,
      prompt: verifyPrompt(issue, {
        baseBranch: update.base,
        gatePassed: factory.verify_command !== undefined,
        ...(factory.verify_command ? { verifyCommand: factory.verify_command } : {}),
      }),
      tool: {
        stage: 'verify',
        submit: async (v) => {
          const answer = judge(validateVerdict(v, criteria.length));
          if (answer.ok) verdict = v;
          return answer;
        },
      },
    });
    const end = await wm.treeState(ws.path);
    if (end.head !== start.head || end.changes !== start.changes) {
      await wm.restore(ws, start.head);
      return this.tainted('verifier');
    }
    if (!verdict) return failure;
    return verdictPasses(verdict)
      ? { kind: 'accepted', summary: verdictReport(verdict, criteria) }
      : { kind: 'rejected', findings: verdictReport(verdict, criteria) };
  }

  private async audit(stage: Stage, run: FactoryRun): Promise<StageResult> {
    const { factory, agent } = this.host.config();
    const wm = this.host.workspaceManager;
    const plan = run.plan!;
    const requirements = requirementsInScope(plan, await this.issuesOf(run.runId));
    const spec = await this.spec(run);
    const key = `factory-${run.runId.slice(0, 8)}-audit`;
    const ws = await wm.createReview(key);
    stage.entry.workspacePath = ws.path;
    try {
      const { signal } = stage.entry.abort;
      const gate = factory.verify_command
        ? await runGate(factory.verify_command, {
            cwd: ws.path,
            timeoutMs: factory.verify_timeout_ms,
            signal,
          })
        : null;
      if (signal.aborted) return { kind: 'aborted' };
      const before = await wm.treeState(ws.path);
      let audit: AuditSubmission | undefined;
      const failure = await this.runAgent(stage, {
        cwd: ws.path,
        permissionMode: agent.permission_mode,
        systemPrompt: AUDITOR_SYSTEM_PROMPT,
        prompt: auditPrompt(plan, {
          spec,
          requirements,
          gate: gate ? { command: factory.verify_command!, ...gate } : null,
          maxTickets: factory.max_tickets,
        }),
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
      if (after.head !== before.head || after.changes !== before.changes)
        return this.tainted('auditor');
      return audit ? { kind: 'audit', audit, gate } : failure;
    } finally {
      await wm.removeReview(key).catch(() => undefined);
    }
  }

  private tainted(who: string): StageFailure {
    return {
      kind: 'failed',
      error: `the ${who} changed the checkout it was judging, so its judgement was discarded`,
      retryable: true,
    };
  }

  /**
   * One agent session. Returns how it ended *without* a submission — callers use it only when their
   * tool executor captured nothing, since an accepted submission stands however the session ended.
   */
  private async runAgent(
    stage: Stage,
    o: {
      cwd: string;
      prompt: string;
      systemPrompt: string;
      permissionMode: NonNullable<RunOptions['permissionMode']>;
      tool: FactoryToolDeps;
    },
  ): Promise<StageFailure | { kind: 'aborted' }> {
    const config = this.host.config();
    const { agent, factory } = config;
    stage.tool = o.tool;
    const model = factory.model ?? agent.model;
    const env = resolveAgentEnv(config);
    const opts: RunOptions = {
      prompt: o.prompt,
      cwd: o.cwd,
      permissionMode: o.permissionMode,
      signal: stage.entry.abort.signal,
      timeoutMs: agent.turn_timeout_ms,
      idleTimeoutMs: agent.idle_timeout_ms,
      settingSources: agent.setting_sources,
      strictMcpConfig: agent.strict_mcp_config,
      streamPartialMessages: agent.stream_partial_messages,
      systemPrompt: o.systemPrompt,
      effort: factory.effort,
      disallowedTools: [...JUDGE_DISALLOWED, ...(agent.disallowed_tools ?? [])],
      mcpConfig: { sdkServers: () => buildFactorySdkMcpServer(o.tool) },
      issueRef: {
        id: stage.key,
        identifier: stage.entry.identifier,
        title: stage.entry.issue.title,
      },
      ...(model !== undefined ? { model } : {}),
      ...(agent.allowed_tools !== undefined ? { allowedTools: agent.allowed_tools } : {}),
      ...(agent.max_budget_usd !== undefined ? { maxBudgetUsd: agent.max_budget_usd } : {}),
      ...(agent.sandbox !== undefined ? { sandbox: agent.sandbox } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
    };
    const dir = path.join(config.logs_root, 'factory', stage.runId);
    const file = path.join(
      dir,
      `${stage.entry.identifier.replaceAll(':', '-')}-${this.host.now()}.jsonl`,
    );
    if (agent.persist_run_log) await mkdir(dir, { recursive: true }).catch(() => undefined);

    let result: RunResult | undefined;
    for await (const ev of this.host.backend.run(opts)) {
      this.host.onAgentEvent(stage.entry, ev);
      if (agent.persist_run_log)
        await appendFile(file, `${redactSecrets(JSON.stringify(ev))}\n`).catch(() => undefined);
      if (ev.type === 'session_started') stage.entry.sessionId = ev.sessionId;
      else if (ev.type === 'result') result = ev.result;
    }
    if (stage.entry.abort.signal.aborted) return { kind: 'aborted' };
    if (!result || result.status === 'success')
      return { kind: 'failed', error: 'the session ended without a submission', retryable: true };
    return {
      kind: 'failed',
      error: result.error ?? result.status,
      retryable: result.status !== 'error_budget' && result.retryable !== false,
      ...(result.errorCategory !== undefined ? { category: result.errorCategory } : {}),
      ...(result.retryAt !== undefined ? { retryAt: result.retryAt } : {}),
    };
  }

  // ---- stage results (on the queue) ----

  private async onStageExit(stage: Stage, result: StageResult): Promise<void> {
    this.stages.delete(stage.key);
    stage.entry.lease?.release();
    const run = await this.addUsage(stage);
    this.host.logger.info(
      { run_id: stage.runId, stage: stage.entry.identifier, result: result.kind },
      'factory stage finished',
    );
    if (this.stopped || !run) return;
    this.host.wake();
    if (result.kind === 'aborted' || !FACTORY_ACTIVE_STATUSES.includes(run.status)) return;
    if (result.kind === 'failed' && result.retryAt !== undefined) {
      this.host.waitForUsageReset(result.retryAt);
      return;
    }
    if (stage.issueId !== undefined) {
      await this.onVerifyExit(stage, stage.issueId, result);
      return;
    }
    if (result.kind === 'failed') {
      const failures = run.stageFailures + 1;
      const gaveUp = !result.retryable || failures >= MAX_STAGE_FAILURES;
      this.backOff(stage.key, failures);
      await this.save({
        ...run,
        stageFailures: failures,
        ...(gaveUp
          ? {
              status: 'failed',
              error: `${stage.kind} failed: ${result.error}`,
              ...(result.category !== undefined ? { errorCategory: result.category } : {}),
            }
          : {}),
      });
      if (gaveUp) this.notBefore.delete(stage.key);
      return;
    }
    this.notBefore.delete(stage.key);
    if (result.kind === 'plan')
      await this.save({
        ...run,
        plan: result.plan,
        stageFailures: 0,
        status: run.autoApprove ? 'materializing' : 'awaiting_approval',
      });
    else if (result.kind === 'audit') await this.onAudit(run, result.audit, result.gate);
  }

  private async onVerifyExit(stage: Stage, issueId: string, result: StageResult): Promise<void> {
    const issue = await this.host.tracker.fetchIssueById(issueId);
    // Deleted, or moved by the operator while it was being verified: theirs to decide now.
    if (!issue?.factory || issue.state !== this.host.config().tracker.review_state) {
      this.regate.delete(issueId);
      return;
    }
    if (result.kind === 'accepted') {
      this.notBefore.delete(stage.key);
      await this.accept(issue, issue.factory, result.summary);
    } else if (result.kind === 'rejected') {
      this.notBefore.delete(stage.key);
      await this.reject(issue, issue.factory, result.findings);
    } else if (result.kind === 'failed') {
      const failures = issue.factory.verifyFailures + 1;
      if (result.retryable && failures < MAX_STAGE_FAILURES) {
        this.backOff(stage.key, failures);
        await this.patchFactory(issue, { ...issue.factory, verifyFailures: failures });
        return;
      }
      this.notBefore.delete(stage.key);
      await this.patchFactory(issue, { ...issue.factory, verifyFailures: 0 });
      await this.sendBack(issue, `verification could not run: ${result.error}`);
    }
  }

  private async accept(issue: NormalizedIssue, f: IssueFactory, summary: string): Promise<void> {
    const { factory, tracker: cfg } = this.host.config();
    const wm = this.host.workspaceManager;
    if (!factory.auto_accept) {
      this.regate.delete(issue.id);
      await this.comment(issue, `✅ Independently verified. Accept it to merge.\n\n${summary}`);
      await this.patchFactory(issue, { ...f, verified: true });
      return;
    }
    // Another ticket was merged meanwhile. Each passed alone; the gate must pass on both together.
    if (factory.verify_command && !(await wm.containsBase(issue))) {
      this.regate.set(issue.id, summary);
      return;
    }
    this.regate.delete(issue.id);
    const merged = await wm.integrate(issue);
    if (merged.conflict) {
      await this.reject(
        issue,
        f,
        `The branch cannot be integrated: ${merged.reason ?? 'merge conflict'}. Merge the base branch into the ticket's branch, resolve every conflict so that both sides keep working, verify, and commit.`,
      );
      return;
    }
    const done = cfg.terminal_states.find((s) => !isCancelState(s))!;
    await this.comment(issue, `✅ Independently verified and merged.\n\n${summary}`);
    await this.tracker()!.updateIssueState(issue.id, done);
    await this.host.finalize({ ...issue, state: done }, done);
  }

  private async reject(issue: NormalizedIssue, f: IssueFactory, findings: string): Promise<void> {
    this.regate.delete(issue.id);
    const max = this.host.config().factory.max_rework_rounds;
    const rounds = f.reworkRounds + 1;
    await this.comment(issue, `❌ Verification ${rounds} rejected this ticket.\n\n${findings}`);
    await this.patchFactory(issue, { ...f, findings, reworkRounds: rounds, verifyFailures: 0 });
    await this.sendBack(
      issue,
      rounds > max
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
  }

  private async onAudit(
    run: FactoryRun,
    audit: AuditSubmission,
    gate: GateResult | null,
  ): Promise<void> {
    const { factory, workspace } = this.host.config();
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
      let delivery: Partial<FactoryRun> = {};
      const branch = `${workspace.branch_prefix}factory-${run.runId.slice(0, 8)}`;
      try {
        const delivered = await this.host.workspaceManager.deliver(branch);
        if (delivered !== null) delivery = { deliveredBranch: delivered };
      } catch (e) {
        delivery = {
          attention: `the work is complete but could not be delivered to the source repository: ${(e as Error).message}`,
        };
      }
      await this.save({ ...audited, status: 'completed', ...delivery });
      this.host.logger.info({ run_id: run.runId }, 'factory run completed');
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
    return issues.reduce((sum, i) => sum + (i.usage?.costUsd ?? 0), run.usage?.costUsd ?? 0);
  }

  /** Fold a finished stage's spend into its run. Returns the updated run. */
  private async addUsage(stage: Stage): Promise<FactoryRun | undefined> {
    const run = this.runs.get(stage.runId);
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

  private backOff(key: string, failures: number): void {
    const max = this.host.config().agent.max_retry_backoff_ms;
    this.notBefore.set(key, this.host.now() + retryDelay(failures, 'failure', max));
  }

  private async patchFactory(issue: NormalizedIssue, factory: IssueFactory): Promise<void> {
    await this.tracker()!.updateIssue(issue.id, { factory });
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

/** The tool result for a submission with these problems. */
function judge(errors: string[]): { ok: boolean; text: string } {
  return errors.length === 0
    ? { ok: true, text: 'Accepted. Stop here.' }
    : { ok: false, text: `Not accepted:\n${errors.map((e) => `- ${e}`).join('\n')}` };
}

function verdictReport(v: VerdictSubmission, criteria: string[]): string {
  return [
    v.summary.trim(),
    '',
    ...[...v.criteria]
      .sort((a, b) => a.criterion - b.criterion)
      .map(
        (c) =>
          `- ${c.met ? 'met' : '**not met**'}: ${criteria[c.criterion - 1]}\n  ${c.evidence.trim().replaceAll('\n', '\n  ')}`,
      ),
    ...(v.blockingIssues.length > 0
      ? ['', 'Must be fixed:', ...v.blockingIssues.map((b) => `- ${b}`)]
      : []),
  ].join('\n');
}
