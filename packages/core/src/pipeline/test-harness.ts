import type {
  AgentEvent,
  AuditSubmission,
  CodingAgentBackend,
  RunOptions,
  ReviewSubmission,
  RunResult,
  VerdictSubmission,
} from '@symphony/agent-backends';
import type { FactoryPlan, FactoryRun, FactoryTicketPlan } from '@symphony/shared';
import { MemoryTracker } from '@symphony/tracker';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { FakeWorkspaceManager, testConfig } from '../test-support.js';

/** Runs a real orchestrator over scripted agents, for the factory and pipeline tests. */
export const REVIEW = 'Human Review';

export const ticket = (key: string, over: Partial<FactoryTicketPlan> = {}): FactoryTicketPlan => ({
  key,
  title: `Build ${key}`,
  description: `Make ${key}`,
  acceptance: [`${key} works`],
  requirementIds: ['R1'],
  blockedBy: [],
  complexity: 'standard',
  ...over,
});
export const plan = (tickets: FactoryTicketPlan[]): FactoryPlan => ({
  summary: 'plan',
  requirements: [{ id: 'R1', text: 'It works' }],
  outOfScope: [],
  assumptions: [],
  tickets,
});
export const verdict = (met: boolean, note = 'observed'): VerdictSubmission => ({
  criteria: [{ criterion: 1, met, evidence: note }],
  blockingIssues: [],
  summary: met ? 'good' : 'bad',
});
export const audit = (met: boolean, followUps: FactoryTicketPlan[] = []): AuditSubmission => ({
  requirements: [{ requirementId: 'R1', status: met ? 'met' : 'unmet', evidence: 'ran it' }],
  followUps,
  summary: '',
});

type Failure = Partial<RunResult> & { status: 'error_execution' };
export interface Script {
  plan?: FactoryPlan | Failure;
  /** Verdict per ticket title and attempt; default: pass. */
  verify?: (title: string, nth: number) => VerdictSubmission | Failure | 'silent';
  /** Report of any other reviewer, by agent id and attempt; default: no findings. */
  review?: (agent: string, nth: number, opts: RunOptions) => ReviewSubmission | Failure | 'silent';
  audit?: (nth: number) => AuditSubmission | Failure;
  /** The conflict resolver at work. */
  resolve?: () => void;
  /** Called while an implementer runs. Default: just parks the ticket for review. */
  implement?: (opts: RunOptions) => Promise<void> | void;
}

export function setup(script: Script, over: Record<string, unknown> = {}) {
  const config = testConfig({
    ...over,
    agent: { max_turns: 1, ...((over['agent'] as object) ?? {}) },
  });
  const tracker = new MemoryTracker({
    activeStates: config.tracker.active_states,
    terminalStates: config.tracker.terminal_states,
  });
  const wm = new FakeWorkspaceManager();
  const calls: RunOptions[] = [];
  const counts = new Map<string, number>();
  let clock = Date.UTC(2030, 0, 1);
  const titleOf = async (key: string): Promise<string> =>
    (await tracker.fetchAllIssues()).find((i) => key.endsWith(i.id))?.title ?? '';

  const backend: CodingAgentBackend = {
    kind: 'claude-sdk',
    async *run(opts): AsyncGenerator<AgentEvent, RunResult, void> {
      calls.push(opts);
      const at = new Date(clock).toISOString();
      const ref = opts.issueRef!;
      yield { type: 'session_started', sessionId: 's', at };
      const nth = (counts.get(ref.id) ?? 0) + 1;
      counts.set(ref.id, nth);
      const tool = orchestrator.stages.get(ref.id)?.tool;
      let failure: Failure | undefined;
      const submit = async (s: unknown): Promise<void> => {
        if (s === 'silent') return;
        if ((s as Failure).status === 'error_execution') {
          failure = s as Failure;
          return;
        }
        const r = await tool!.submit(s as never);
        if (!r.ok) throw new Error(r.text);
      };
      if (tool?.stage === 'plan') await submit(script.plan ?? plan([ticket('a')]));
      else if (tool?.stage === 'verify')
        await submit(script.verify?.(await titleOf(ref.id), nth) ?? verdict(true));
      else if (tool?.stage === 'audit') await submit(script.audit?.(nth) ?? audit(true));
      else if (tool?.stage === 'review') {
        const agent = ref.id.startsWith('review:')
          ? ref.id.split(':')[1]!
          : ref.title.split(' ')[0]!;
        await submit(
          script.review?.(agent, nth, opts) ?? { findings: [], summary: `${agent} is content` },
        );
      } else if (ref.id.startsWith('check:')) script.resolve?.();
      else {
        await script.implement?.(opts);
        await tracker.updateIssueState(ref.id, REVIEW);
      }
      yield {
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        costUsd: 1,
        absolute: true,
        at,
      };
      const result: RunResult = {
        status: 'success',
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        ...failure,
      };
      yield { type: 'result', result, at };
      return result;
    },
  };
  const make = () =>
    new Orchestrator({ tracker, backend, workspaceManager: wm, config, now: () => clock });
  let orchestrator = make();

  /** Poll until `done`, advancing the injected clock so backoffs elapse. */
  const drive = async (done: () => boolean | Promise<boolean>, max = 80): Promise<void> => {
    for (let i = 0; i < max; i++) {
      await orchestrator.runOnce();
      await new Promise((r) => setTimeout(r, 2));
      // The verification command is a real process, while the clock below is not: let it finish.
      const patience = Date.now() + 10_000;
      while (orchestrator.stages.count() > 0 && Date.now() < patience)
        await new Promise((r) => setTimeout(r, 2));
      await orchestrator.settle();
      if (await done()) return;
      clock += 60_000;
    }
    throw new Error(
      `not reached; run: ${JSON.stringify(orchestrator.factory.list()[0])}; tickets: ${JSON.stringify(await tracker.fetchAllIssues())}`,
    );
  };
  const start = async (autoApprove = true): Promise<string> => {
    const r = await orchestrator.factory.start({ spec: '# Spec', specName: 's.md', autoApprove });
    if (!r.ok) throw new Error(r.error);
    return r.run.runId;
  };
  /** A ticket the operator wrote and assigned to an agent. */
  const assign = async (title: string, description = ''): Promise<string> =>
    (await tracker.createIssue({ title, description, stateName: 'Todo' })).id;
  return {
    assign,
    issue: async (id: string) => (await tracker.fetchIssueById(id))!,
    /** Prompts of a session, by ticket id or stage key. */
    prompts: (id: string) => calls.filter((c) => c.issueRef!.id === id).map((c) => c.prompt),
    tracker,
    wm,
    calls,
    config,
    drive,
    start,
    orch: () => orchestrator,
    restart: () => (orchestrator = make()),
    run: (): FactoryRun => orchestrator.factory.list()[0]!,
    status: (s: FactoryRun['status']) => () => orchestrator.factory.list()[0]?.status === s,
    byTitle: async (t: string) => (await tracker.fetchAllIssues()).find((i) => i.title === t)!,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
  };
}
