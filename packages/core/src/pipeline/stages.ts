import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  buildFactorySdkMcpServer,
  type AgentEvent,
  type CodingAgentBackend,
  type FactoryToolDeps,
  type RunOptions,
  type RunResult,
} from '@symphony/agent-backends';
import type { ErrorCategory, LiveStage } from '@symphony/shared';
import { resolveAgentEnv } from '../config/agent-env.js';
import type { SymphonyConfig } from '../config/resolve.js';
import type { SlotLease } from '../host/slot-pool.js';
import type { Logger } from '../observability/logger.js';
import { retryDelay } from '../orchestrator/dispatch.js';
import { newRunningEntry, type RunningEntry } from '../orchestrator/state.js';
import { redactSecrets } from '../orchestrator/worker.js';
import type { PipelineAgent } from './agents.js';

/** What stages need from the orchestrator that owns them. */
export interface StageHost {
  backend: CodingAgentBackend;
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
}

export interface StageFailure {
  kind: 'failed';
  error: string;
  retryable: boolean;
  category?: ErrorCategory;
  retryAt?: number;
}
export type StageEnd = StageFailure | { kind: 'aborted' };

export interface StageSpec {
  key: string;
  step: string;
  /** What it works on (ticket or run). Stages of different subjects never share a checkout. */
  subject: string;
  issueId: string | null;
  /** Shown to the operator: the ticket's identifier or the specification's name. */
  identifier: string;
  /** Needs its checkout to itself; the others only read. */
  exclusive: boolean;
}

export interface Stage extends StageSpec {
  /** Reuses the ticket runs' event buffer, live log and token accounting. */
  entry: RunningEntry;
  /** The operator asked to go on without it. */
  skipped?: boolean;
  /** The submission executor (exposed for tests, which have no MCP client). */
  tool?: FactoryToolDeps;
}

/** Infrastructure failures in a row before a stage gives up (a rejection is not a failure). */
export const MAX_STAGE_FAILURES = 3;

/** Tools a judge has no use for: it reports, and nobody is there to answer it. */
const JUDGE_DISALLOWED = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'AskUserQuestion'];

/** Runs everything that is not an implementation: planner, checks, reviewers, release, auditor. */
export class StageRunner {
  private readonly stages = new Map<string, Stage>();
  /** Stage key → earliest next start after a failure. */
  private readonly notBefore = new Map<string, number>();
  private stopped = false;
  /** The current tick had a stage to start but no room for it. */
  private starved = false;

  constructor(private readonly host: StageHost) {}

  // ---- queries ----

  count(): number {
    return this.stages.size;
  }

  get(key: string): Stage | undefined {
    return this.stages.get(key);
  }

  all(): Stage[] {
    return [...this.stages.values()];
  }

  live(subjects?: ReadonlySet<string>): LiveStage[] {
    return this.all()
      .filter((s) => subjects === undefined || subjects.has(s.subject))
      .map((s) => ({
        key: s.key,
        step: s.step,
        issueId: s.issueId,
        identifier: s.identifier,
        startedAt: new Date(s.entry.startedAt).toISOString(),
      }));
  }

  /** single_dir: implementations must keep out of the shared checkout. */
  needsRepo(): boolean {
    return this.stages.size > 0 || this.starved;
  }

  wantsSlot(): boolean {
    return this.starved;
  }

  // ---- lifecycle ----

  beginTick(): void {
    this.starved = false;
  }

  abort(which: (s: Stage) => boolean): void {
    for (const s of this.stages.values()) if (which(s)) s.entry.abort.abort();
  }

  /** Abort live stages for shutdown; the persisted state restarts them next time. */
  stop(): void {
    this.stopped = true;
    this.abort(() => true);
  }

  backOff(key: string, failures: number): void {
    const max = this.host.config().agent.max_retry_backoff_ms;
    this.notBefore.set(key, this.host.now() + retryDelay(failures, 'failure', max));
  }

  clearBackOff(key: string): void {
    this.notBefore.delete(key);
  }

  /**
   * Start a stage unless it is running, backing off, or has no room. `onExit` runs on the queue; a
   * stage cut short by shutdown or a usage limit reports `aborted`, since the next tick redoes it.
   */
  start<T extends { kind: string }>(
    spec: StageSpec,
    work: (stage: Stage) => Promise<T | StageEnd>,
    onExit: (stage: Stage, result: T | StageEnd) => Promise<void>,
  ): void {
    if (this.stages.has(spec.key) || (this.notBefore.get(spec.key) ?? 0) > this.host.now()) return;
    const live = this.all();
    if (spec.exclusive && live.some((s) => s.subject === spec.subject && s.exclusive)) return;
    const crowded =
      this.host.config().workspace.mode === 'single_dir' &&
      live.some((s) => s.subject !== spec.subject);
    const lease = crowded ? null : this.host.acquireSlot();
    if (!lease) {
      this.starved = true;
      return;
    }
    // A synthetic ticket: live logs and accounting are keyed by the stage, not by the real ticket.
    const entry = newRunningEntry(
      {
        id: spec.key,
        identifier: spec.identifier,
        title: `${spec.step} ${spec.identifier}`,
        description: null,
        priority: null,
        state: spec.step,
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
    const stage: Stage = { ...spec, entry };
    this.stages.set(spec.key, stage);
    const log = { stage: spec.step, subject: spec.identifier };
    this.host.logger.info(log, 'stage started');
    void work(stage)
      .catch(
        (e: unknown): StageFailure => ({
          kind: 'failed',
          error: e instanceof Error ? e.message : String(e),
          retryable: true,
        }),
      )
      .then((result) =>
        this.host.enqueue(async () => {
          this.stages.delete(spec.key);
          lease.release();
          this.host.logger.info({ ...log, result: result.kind }, 'stage finished');
          let end = result;
          if (result.kind === 'failed' && (result as StageFailure).retryAt !== undefined) {
            this.host.waitForUsageReset((result as StageFailure).retryAt!);
            end = { kind: 'aborted' };
          }
          if (this.stopped) end = { kind: 'aborted' };
          else this.host.wake();
          await onExit(stage, end);
        }),
      )
      .catch((e: unknown) =>
        this.host.logger.error({ ...log, error: String(e) }, 'stage exit failed'),
      );
  }

  /**
   * One agent session. Returns how it ended *without* a submission — callers use it only when their
   * tool executor captured nothing, since an accepted submission stands however the session ended.
   */
  async runAgent(
    stage: Stage,
    o: {
      cwd: string;
      prompt: string;
      systemPrompt: string;
      /** `read`: cannot change anything. `run`: may run things. `write`: may also edit. */
      access: 'read' | 'run' | 'write';
      agent: Pick<PipelineAgent, 'id' | 'model' | 'effort'>;
      tool?: FactoryToolDeps;
    },
  ): Promise<StageEnd | { kind: 'ended' }> {
    const config = this.host.config();
    const { agent, pipeline } = config;
    const { tool } = o;
    if (tool) stage.tool = tool;
    else delete stage.tool;
    const model = o.agent.model ?? pipeline.model ?? agent.model;
    const env = resolveAgentEnv(config);
    const opts: RunOptions = {
      prompt: o.prompt,
      cwd: o.cwd,
      permissionMode: o.access === 'read' ? 'plan' : agent.permission_mode,
      signal: stage.entry.abort.signal,
      timeoutMs: agent.turn_timeout_ms,
      idleTimeoutMs: agent.idle_timeout_ms,
      settingSources: agent.setting_sources,
      strictMcpConfig: agent.strict_mcp_config,
      streamPartialMessages: agent.stream_partial_messages,
      systemPrompt: o.systemPrompt,
      effort: o.agent.effort ?? pipeline.effort,
      disallowedTools: [
        ...(o.access === 'write' ? ['AskUserQuestion'] : JUDGE_DISALLOWED),
        ...(agent.disallowed_tools ?? []),
      ],
      issueRef: {
        id: stage.key,
        identifier: stage.identifier,
        title: `${o.agent.id} ${stage.identifier}`,
      },
      ...(tool ? { mcpConfig: { sdkServers: () => buildFactorySdkMcpServer(tool) } } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(agent.allowed_tools !== undefined ? { allowedTools: agent.allowed_tools } : {}),
      ...(agent.max_budget_usd !== undefined ? { maxBudgetUsd: agent.max_budget_usd } : {}),
      ...(agent.sandbox !== undefined ? { sandbox: agent.sandbox } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
    };
    const dir = path.join(config.logs_root, 'pipeline');
    const name = `${stage.identifier}-${o.agent.id}-${this.host.now()}`;
    const file = path.join(dir, `${name.replaceAll(/[^\w.-]/g, '_')}.jsonl`);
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
    if (!result || result.status === 'success') return { kind: 'ended' };
    return {
      kind: 'failed',
      error: result.error ?? result.status,
      retryable: result.status !== 'error_budget' && result.retryable !== false,
      ...(result.errorCategory !== undefined ? { category: result.errorCategory } : {}),
      ...(result.retryAt !== undefined ? { retryAt: result.retryAt } : {}),
    };
  }
}

/** A session that ended without the submission it was asked for. */
export function unsubmitted(end: StageEnd | { kind: 'ended' }): StageEnd {
  return end.kind === 'ended'
    ? { kind: 'failed', error: 'the session ended without a submission', retryable: true }
    : end;
}

export function tainted(who: string): StageFailure {
  return {
    kind: 'failed',
    error: `the ${who} changed the checkout it was judging, so its judgement was discarded`,
    retryable: true,
  };
}

/** The tool result for a submission with these problems. */
export function judge(errors: string[]): { ok: boolean; text: string } {
  return errors.length === 0
    ? { ok: true, text: 'Accepted. Stop here.' }
    : { ok: false, text: `Not accepted:\n${errors.map((e) => `- ${e}`).join('\n')}` };
}
