import type { AgentEvent } from '@symphony/agent-backends';

export interface TokenState {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  lastReportedInput: number;
  lastReportedOutput: number;
  lastReportedTotal: number;
  lastReportedCacheRead: number;
  lastReportedCacheCreation: number;
  lastReportedCost: number;
}

export function emptyTokenState(): TokenState {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
    lastReportedInput: 0,
    lastReportedOutput: 0,
    lastReportedTotal: 0,
    lastReportedCacheRead: 0,
    lastReportedCacheCreation: 0,
    lastReportedCost: 0,
  };
}

export interface TokenDelta {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

/**
 * Integrate a usage event into a per-session token state (SPEC §13.5).
 * Only ABSOLUTE thread totals feed cumulative accounting; delta-style payloads
 * are ignored. Deltas are computed vs the last-reported absolute totals to avoid
 * double counting. Returns the positive delta to add to global totals.
 */
export function integrateUsage(
  state: TokenState,
  ev: Extract<AgentEvent, { type: 'usage' }>,
): TokenDelta {
  if (!ev.absolute)
    return {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      costUsd: 0,
    };

  const nextInput = ev.inputTokens ?? state.lastReportedInput;
  const nextOutput = ev.outputTokens ?? state.lastReportedOutput;
  const nextTotal = ev.totalTokens ?? nextInput + nextOutput;
  const nextCacheRead = ev.cacheReadTokens ?? state.lastReportedCacheRead;
  const nextCacheCreation = ev.cacheCreationTokens ?? state.lastReportedCacheCreation;
  const nextCost = ev.costUsd ?? state.lastReportedCost;

  const dInput = Math.max(0, nextInput - state.lastReportedInput);
  const dOutput = Math.max(0, nextOutput - state.lastReportedOutput);
  const dTotal = Math.max(0, nextTotal - state.lastReportedTotal);
  const dCacheRead = Math.max(0, nextCacheRead - state.lastReportedCacheRead);
  const dCacheCreation = Math.max(0, nextCacheCreation - state.lastReportedCacheCreation);
  const dCost = Math.max(0, nextCost - state.lastReportedCost);

  state.inputTokens += dInput;
  state.outputTokens += dOutput;
  state.totalTokens += dTotal;
  state.cacheReadTokens += dCacheRead;
  state.cacheCreationTokens += dCacheCreation;
  state.costUsd += dCost;
  state.lastReportedInput = Math.max(state.lastReportedInput, nextInput);
  state.lastReportedOutput = Math.max(state.lastReportedOutput, nextOutput);
  state.lastReportedTotal = Math.max(state.lastReportedTotal, nextTotal);
  state.lastReportedCacheRead = Math.max(state.lastReportedCacheRead, nextCacheRead);
  state.lastReportedCacheCreation = Math.max(state.lastReportedCacheCreation, nextCacheCreation);
  state.lastReportedCost = Math.max(state.lastReportedCost, nextCost);

  return {
    inputTokens: dInput,
    outputTokens: dOutput,
    totalTokens: dTotal,
    cacheReadTokens: dCacheRead,
    cacheCreationTokens: dCacheCreation,
    costUsd: dCost,
  };
}

/**
 * Reset the last-reported baselines at a TURN boundary (the `result` event). Each backend run()
 * reports absolutes that are PER QUERY, not thread-cumulative across resumed turns — without this
 * reset a later turn's usage would be diffed against the previous turn's totals and undercounted
 * (turn 2 counted as max(0, U2−U1) instead of U2). Accumulated totals are untouched.
 */
export function resetTurnBaseline(state: TokenState): void {
  state.lastReportedInput = 0;
  state.lastReportedOutput = 0;
  state.lastReportedTotal = 0;
  state.lastReportedCacheRead = 0;
  state.lastReportedCacheCreation = 0;
  state.lastReportedCost = 0;
}
