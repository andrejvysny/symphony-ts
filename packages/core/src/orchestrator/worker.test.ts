import { describe, expect, it } from 'vitest';
import { MemoryTracker } from '@symphony/tracker';
import { PromptBuilder } from '../prompt/builder.js';
import { FakeWorkspaceManager, MockBackend, makeIssue, testConfig } from '../test-support.js';
import { runWorker } from './worker.js';

const ctx = (issue: ReturnType<typeof makeIssue>) => ({
  issue,
  attempt: null,
  signal: new AbortController().signal,
  emit: () => {},
  onSession: () => {},
  onWorktree: () => {},
  onProcess: () => {},
});

describe('runWorker — one delegation + one nudge', () => {
  it('issues turn 1 as the full task and turn 2 as a finish-up nudge, then exhausts', async () => {
    // Succeeds every turn but never parks the issue for review → it stays active.
    const backend = new MockBackend([{ status: 'success' }]);
    const config = testConfig({
      agent: { max_turns: 2, stall_timeout_ms: 0, persist_run_log: false },
    });
    const issue = makeIssue({ id: 'nudge1', identifier: 'NUDGE-1', state: 'In Progress' });
    const tracker = new MemoryTracker({
      issues: [issue],
      activeStates: config.tracker.active_states,
      terminalStates: config.tracker.terminal_states,
    });

    const outcome = await runWorker(
      {
        tracker,
        workspaceManager: new FakeWorkspaceManager(),
        promptBuilder: new PromptBuilder('do {{ issue.identifier }}'),
        backend,
        config,
      },
      ctx(issue),
    );

    expect(backend.calls.length).toBe(2); // one delegation + exactly one nudge
    expect(backend.calls[0]!.prompt).toBe('do NUDGE-1'); // turn 1 = the rendered task
    const nudge = backend.calls[1]!.prompt;
    expect(nudge).toContain('stopped before parking'); // tailored finish-up nudge
    expect(nudge).not.toMatch(/turn \d+ of \d+/i); // no turn-budget framing
    // Still active after the nudge → exhausted (the orchestrator blocks at max_continuations=1).
    expect(outcome).toEqual({ kind: 'completed', disposition: 'exhausted' });
  });

  it('sends a resume prompt, NOT the full delegation, when turn 1 resumes a session', async () => {
    const backend = new MockBackend([{ status: 'success' }]);
    const config = testConfig({
      agent: { max_turns: 2, stall_timeout_ms: 0, persist_run_log: false },
    });
    const issue = makeIssue({ id: 'res1', identifier: 'RES-1', state: 'In Progress' });
    const tracker = new MemoryTracker({
      issues: [issue],
      activeStates: config.tracker.active_states,
      terminalStates: config.tracker.terminal_states,
    });
    tracker.setState('res1', 'Human Review'); // agent finishes on the resumed turn

    await runWorker(
      {
        tracker,
        workspaceManager: new FakeWorkspaceManager(),
        promptBuilder: new PromptBuilder('do {{ issue.identifier }}'),
        backend,
        config,
      },
      { ...ctx(issue), resumeSessionId: 'sess-prior' },
    );

    expect(backend.calls.length).toBe(1);
    // The resumed session already holds the full task — turn 1 must re-orient, not re-delegate.
    expect(backend.calls[0]!.prompt).not.toBe('do RES-1');
    expect(backend.calls[0]!.prompt).toContain('pick up where you left off');
    expect(backend.calls[0]!.resumeSessionId).toBe('sess-prior');
  });

  it('completes in a single delegation when the agent parks the issue (no nudge)', async () => {
    const backend = new MockBackend([{ status: 'success' }]);
    const config = testConfig({
      agent: { max_turns: 2, stall_timeout_ms: 0, persist_run_log: false },
    });
    const issue = makeIssue({ id: 'one1', identifier: 'ONE-1', state: 'In Progress' });
    const tracker = new MemoryTracker({
      issues: [issue],
      activeStates: config.tracker.active_states,
      terminalStates: config.tracker.terminal_states,
    });
    // The agent parks it for review during turn 1 → leaves the active set.
    tracker.setState('one1', 'Human Review');

    const outcome = await runWorker(
      {
        tracker,
        workspaceManager: new FakeWorkspaceManager(),
        promptBuilder: new PromptBuilder('do {{ issue.identifier }}'),
        backend,
        config,
      },
      ctx(issue),
    );

    expect(backend.calls.length).toBe(1); // one delegation, no nudge
    expect(outcome).toEqual({ kind: 'completed', disposition: 'nonactive' });
  });
});

describe('runWorker — complexity-profile routing (claude-sdk)', () => {
  const run = async (opts: {
    issue: ReturnType<typeof makeIssue>;
    agent?: Record<string, unknown>;
    park?: boolean;
  }) => {
    const backend = new MockBackend([{ status: 'success' }]);
    const config = testConfig({
      agent: { max_turns: 2, stall_timeout_ms: 0, persist_run_log: false, ...(opts.agent ?? {}) },
    });
    const tracker = new MemoryTracker({
      issues: [opts.issue],
      activeStates: config.tracker.active_states,
      terminalStates: config.tracker.terminal_states,
    });
    if (opts.park !== false) tracker.setState(opts.issue.id, 'Human Review');
    await runWorker(
      {
        tracker,
        workspaceManager: new FakeWorkspaceManager(),
        promptBuilder: new PromptBuilder('do {{ issue.identifier }}'),
        backend,
        config,
      },
      ctx(opts.issue),
    );
    return { backend, tracker, config };
  };

  it('simple → profile effort medium + the light verification contract', async () => {
    const { backend } = await run({
      issue: makeIssue({ id: 'p1', state: 'In Progress', complexity: 'simple' }),
    });
    const call = backend.calls[0]!;
    expect(call.effort).toBe('medium');
    expect(call.systemPrompt).toContain('narrowest check');
    expect(call.systemPrompt).toContain('tracker_escalate');
    expect(call.systemPrompt).not.toContain('read your complete diff');
  });

  it('standard (and unrated) inherit global knobs with the full contract', async () => {
    const { backend } = await run({ issue: makeIssue({ id: 'p2', state: 'In Progress' }) });
    const call = backend.calls[0]!;
    expect(call.effort).toBeUndefined(); // standard profile has no effort default
    expect(call.systemPrompt).toContain('read your complete diff');
    expect(call.systemPrompt).not.toContain('tracker_escalate');
  });

  it('complex → xhigh effort with the full contract', async () => {
    const { backend } = await run({
      issue: makeIssue({ id: 'p3', state: 'In Progress', complexity: 'complex' }),
    });
    expect(backend.calls[0]!.effort).toBe('xhigh');
    expect(backend.calls[0]!.systemPrompt).toContain('read your complete diff');
  });

  it("the ticket's own effort/model beat the profile; profile.model beats agent.model", async () => {
    const { backend } = await run({
      issue: makeIssue({ id: 'p4', state: 'In Progress', complexity: 'complex', effort: 'low' }),
      agent: { model: 'global-model', profiles: { complex: { model: 'profile-model' } } },
    });
    expect(backend.calls[0]!.effort).toBe('low'); // issue override wins
    expect(backend.calls[0]!.model).toBe('profile-model'); // profile beats global

    const { backend: b2 } = await run({
      issue: makeIssue({
        id: 'p5',
        state: 'In Progress',
        complexity: 'complex',
        model: 'ticket-model',
      }),
      agent: { model: 'global-model', profiles: { complex: { model: 'profile-model' } } },
    });
    expect(b2.calls[0]!.model).toBe('ticket-model'); // issue beats profile
  });

  it('default_profile routes unrated tickets; profile.max_agent_steps maps to SDK maxTurns', async () => {
    const { backend } = await run({
      issue: makeIssue({ id: 'p6', state: 'In Progress' }),
      agent: { default_profile: 'simple', profiles: { simple: { max_agent_steps: 7 } } },
    });
    expect(backend.calls[0]!.effort).toBe('medium'); // simple profile applied via default_profile
    expect(backend.calls[0]!.maxTurns).toBe(7);
    expect(backend.calls[0]!.systemPrompt).toContain('narrowest check');
  });

  it('agent.system_prompt override is passed verbatim (no profile-scaled text)', async () => {
    const { backend } = await run({
      issue: makeIssue({ id: 'p7', state: 'In Progress', complexity: 'simple' }),
      agent: { system_prompt: 'CUSTOM CONTRACT' },
    });
    expect(backend.calls[0]!.systemPrompt).toBe('CUSTOM CONTRACT');
    expect(backend.calls[0]!.effort).toBe('medium'); // effort routing still applies
  });

  it('non-SDK backends keep the flat resolution: no profile effort, full contract, no escalation wording', async () => {
    const { backend } = await run({
      issue: makeIssue({ id: 'p8', state: 'In Progress', complexity: 'simple' }),
      agent: { backend: 'codex-cli' },
    });
    const call = backend.calls[0]!;
    expect(call.effort).toBeUndefined(); // simple profile NOT applied
    expect(call.systemPrompt).toContain('read your complete diff'); // full variant
    expect(call.systemPrompt).not.toContain('tracker_escalate');
  });

  it('turn 2 re-reads the issue: a mid-run escalation raises effort + contract for the next turn', async () => {
    // ctx.issue snapshot is unrated (light-eligible? no — unrated = standard), while the TRACKER
    // already holds the escalated rating: turn 1 runs from the snapshot, turn 2 must re-resolve.
    const snapshot = makeIssue({ id: 'p9', state: 'In Progress', complexity: 'simple' });
    const tracked = { ...snapshot, complexity: 'complex' as const };
    const backend = new MockBackend([{ status: 'success' }]);
    const config = testConfig({
      agent: { max_turns: 2, stall_timeout_ms: 0, persist_run_log: false },
    });
    const tracker = new MemoryTracker({
      issues: [tracked],
      activeStates: config.tracker.active_states,
      terminalStates: config.tracker.terminal_states,
    });
    await runWorker(
      {
        tracker,
        workspaceManager: new FakeWorkspaceManager(),
        promptBuilder: new PromptBuilder('do {{ issue.identifier }}'),
        backend,
        config,
      },
      ctx(snapshot),
    );
    expect(backend.calls.length).toBe(2);
    expect(backend.calls[0]!.effort).toBe('medium'); // turn 1: the stale 'simple' snapshot
    expect(backend.calls[0]!.systemPrompt).toContain('narrowest check');
    expect(backend.calls[1]!.effort).toBe('xhigh'); // turn 2: re-read → escalated profile
    expect(backend.calls[1]!.systemPrompt).toContain('read your complete diff');
  });
});
