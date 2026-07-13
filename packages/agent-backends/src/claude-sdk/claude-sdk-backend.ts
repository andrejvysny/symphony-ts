import {
  query,
  type CanUseTool,
  type HookJSONOutput,
  type McpServerConfig,
  type Options,
  type SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  nowIso,
  type AgentEvent,
  type AgentRunStatus,
  type CodingAgentBackend,
  type RunOptions,
  type RunResult,
} from '../backend.js';
import type { ErrorCategory } from '@symphony/shared';
import { classify } from '../failure-classification.js';
import { baseToolName, blockedReasonFor, NEEDS_INPUT_TOOLS } from '../needs-input.js';

function mapSubtype(subtype: string): AgentRunStatus {
  switch (subtype) {
    case 'success':
      return 'success';
    case 'error_max_turns':
      return 'error_max_turns';
    case 'error_max_budget_usd':
      return 'error_budget';
    default:
      return 'error_execution';
  }
}

interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

function blocksOf(message: unknown): ContentBlock[] {
  const content = (message as { content?: unknown })?.content;
  if (Array.isArray(content)) return content as ContentBlock[];
  return [];
}

/**
 * Drives local Claude Code via the Agent SDK `query()`. Normalizes SDK messages
 * into the shared AgentEvent vocabulary. One `run()` call = one turn.
 */
export class ClaudeCodeSdkBackend implements CodingAgentBackend {
  readonly kind = 'claude-sdk';

  async *run(opts: RunOptions): AsyncGenerator<AgentEvent, RunResult, void> {
    const ac = new AbortController();
    if (opts.signal) {
      if (opts.signal.aborted) ac.abort();
      else opts.signal.addEventListener('abort', () => ac.abort(), { once: true });
    }

    let blockedReason: string | undefined;
    const canUseTool: CanUseTool = async (toolName, input) => {
      if (NEEDS_INPUT_TOOLS.has(baseToolName(toolName))) {
        blockedReason = blockedReasonFor(toolName, input);
        return {
          behavior: 'deny',
          message:
            'Question recorded for the operator; this run is parked. Stop working — do not guess an answer.',
          interrupt: true,
        };
      }
      return { behavior: 'allow', updatedInput: input };
    };

    // The sanctioned blocked-signal (system-prompt <blocked>): the agent calls AskUserQuestion and
    // the run parks for an operator. A PreToolUse hook fires under EVERY permission mode (incl.
    // bypassPermissions, where canUseTool may never be consulted), so this is the reliable
    // interception; canUseTool above stays as a second net.
    const askUserQuestionHook = async (hookInput: unknown): Promise<HookJSONOutput> => {
      const h = hookInput as { tool_name?: string; tool_input?: unknown };
      blockedReason = blockedReasonFor(h.tool_name ?? 'AskUserQuestion', h.tool_input);
      return {
        continue: false,
        stopReason: 'operator input required; run parked for a human',
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            'Question recorded for the operator; this run is parked. Stop working — do not guess an answer.',
        },
      };
    };

    const permissionMode = opts.permissionMode ?? 'bypassPermissions';
    const options: Options = {
      cwd: opts.cwd,
      permissionMode,
      // The SDK requires this explicit opt-in for bypassPermissions; without it the mode may
      // silently degrade to routing every tool through canUseTool instead of a true bypass.
      ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
      canUseTool,
      hooks: {
        PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [askUserQuestionHook] }],
      },
      abortController: ac,
      // Live deltas only when requested (default off → full-message granularity).
      includePartialMessages: opts.streamPartialMessages ?? false,
      // Settings layers to inherit. Default `['project','local']` (worktree's own .claude config),
      // dropping the host-global `user` layer for reproducibility; configurable via agent.setting_sources.
      settingSources: opts.settingSources ?? ['project', 'local'],
      stderr: () => {},
    };
    if (opts.model !== undefined) options.model = opts.model;
    if (opts.maxTurns !== undefined) options.maxTurns = opts.maxTurns;
    if (opts.maxBudgetUsd !== undefined) options.maxBudgetUsd = opts.maxBudgetUsd;
    if (opts.allowedTools !== undefined) options.allowedTools = opts.allowedTools;
    if (opts.disallowedTools !== undefined) options.disallowedTools = opts.disallowedTools;
    if (opts.resumeSessionId !== undefined) options.resume = opts.resumeSessionId;
    if (opts.mcpConfig?.sdkServers !== undefined) {
      // Build a FRESH server instance for this run: an SDK MCP server can only be
      // connected to one transport at a time, so concurrent runs must not share one.
      options.mcpServers = opts.mcpConfig.sdkServers() as Record<string, McpServerConfig>;
    }
    // System prompt: layer Symphony's operating contract on Claude Code's built-in preset
    // (its tool/coding/safety guidance) instead of the SDK's bare default (which omits them).
    options.systemPrompt =
      opts.systemPrompt !== undefined && opts.systemPrompt.length > 0
        ? { type: 'preset', preset: 'claude_code', append: opts.systemPrompt }
        : { type: 'preset', preset: 'claude_code' };
    if (opts.effort !== undefined) options.effort = opts.effort;
    if (opts.thinking !== undefined)
      options.thinking = opts.thinking === 'adaptive' ? { type: 'adaptive' } : { type: 'disabled' };
    // Extra env (e.g. CLAUDE_CONFIG_DIR to select a Claude account). The SDK REPLACES the subprocess
    // env when `env` is set, so spread process.env first — otherwise PATH/HOME are lost.
    if (opts.env !== undefined && Object.keys(opts.env).length > 0)
      options.env = { ...(process.env as Record<string, string>), ...opts.env };

    let sessionId: string | undefined;
    let result: RunResult | undefined;

    // Enforce a per-run wall-clock timeout (the SDK does not honor one itself): abort and
    // report turn_timeout. External-signal aborts are handled by the worker, which
    // re-checks signal.aborted and returns `aborted` before inspecting this result.
    let timedOut = false;
    const timeoutMs = opts.timeoutMs;
    const timeoutTimer =
      timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            ac.abort();
          }, timeoutMs)
        : undefined;

    // Soft idle watchdog: abort if no SDK message arrives for `idleTimeoutMs`. Reset on every
    // message, and SUSPENDED while a tool_use awaits its tool_result — a long silent Bash (test
    // suite, build) emits nothing between the call and its result and must not be killed as idle;
    // the hard `timeoutMs` stays the backstop for a genuinely hung tool. 0/undefined disables.
    let idledOut = false;
    const idleMs = opts.idleTimeoutMs ?? 0;
    const pendingTools = new Set<string>();
    let idleTimer: NodeJS.Timeout | undefined;
    const armIdle = (): void => {
      if (idleMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      if (pendingTools.size > 0) return; // a tool is executing — not idle
      idleTimer = setTimeout(() => {
        idledOut = true;
        ac.abort();
      }, idleMs);
    };
    armIdle();

    try {
      for await (const msg of query({
        prompt: opts.prompt,
        options,
      }) as AsyncGenerator<SDKMessage>) {
        switch (msg.type) {
          case 'system': {
            if (msg.subtype === 'init') {
              sessionId = msg.session_id;
              yield { type: 'session_started', sessionId: msg.session_id, at: nowIso() };
            }
            break;
          }
          case 'assistant': {
            for (const block of blocksOf(msg.message)) {
              if (block.type === 'text' && block.text) {
                yield { type: 'text_delta', text: block.text, at: nowIso() };
              } else if (block.type === 'tool_use') {
                if (block.id) pendingTools.add(block.id);
                yield {
                  type: 'tool_use',
                  toolName: block.name ?? 'unknown',
                  toolUseId: block.id ?? '',
                  input: block.input,
                  at: nowIso(),
                };
              }
            }
            break;
          }
          case 'user': {
            for (const block of blocksOf(msg.message)) {
              if (block.type === 'tool_result') {
                if (block.tool_use_id) pendingTools.delete(block.tool_use_id);
                yield {
                  type: 'tool_result',
                  toolUseId: block.tool_use_id ?? '',
                  isError: block.is_error === true,
                  content: block.content,
                  at: nowIso(),
                };
              }
            }
            break;
          }
          case 'result': {
            // `result.usage` is the absolute usage for THIS query() (one run = one turn here).
            // The orchestrator integrates it as an absolute total and adds the positive delta
            // (token-accounting.ts). Note: across resumed continuation turns the SDK does not
            // expose a thread-cumulative total, so multi-turn-within-one-worker token totals may
            // be approximate; `max_budget_usd` is the authoritative per-run spend bound.
            const usage = msg.usage as
              | {
                  input_tokens?: number;
                  output_tokens?: number;
                  cache_read_input_tokens?: number;
                  cache_creation_input_tokens?: number;
                }
              | undefined;
            const inputTokens = usage?.input_tokens ?? 0;
            const outputTokens = usage?.output_tokens ?? 0;
            // Cache tokens are the bulk of real input volume on agentic runs — report them
            // separately (NOT folded into inputTokens) so accounting reflects true throughput.
            const cacheReadTokens = usage?.cache_read_input_tokens ?? 0;
            const cacheCreationTokens = usage?.cache_creation_input_tokens ?? 0;
            yield {
              type: 'usage',
              inputTokens,
              outputTokens,
              totalTokens: inputTokens + outputTokens,
              cacheReadTokens,
              cacheCreationTokens,
              costUsd: msg.total_cost_usd,
              absolute: true,
              at: nowIso(),
            };
            const status: AgentRunStatus = blockedReason ? 'blocked' : mapSubtype(msg.subtype);
            result = {
              status,
              inputTokens,
              outputTokens,
              totalTokens: inputTokens + outputTokens,
              cacheReadTokens,
              cacheCreationTokens,
              costUsd: msg.total_cost_usd,
              numTurns: msg.num_turns,
              ...(sessionId !== undefined ? { sessionId } : {}),
            };
            if (status === 'blocked') {
              // Carry the captured question as the blocked reason (worker → BlockedEntry → UI).
              result.error = blockedReason ?? 'operator input required';
              yield {
                type: 'input_required',
                reason: blockedReason ?? 'operator input required',
                at: nowIso(),
              };
            } else if (msg.subtype === 'success') {
              yield { type: 'turn_completed', at: nowIso() };
            } else {
              const error = msg.errors?.join('; ') || msg.subtype;
              const c = classify({ text: error });
              // A budget stop is a hard cap (operator must raise max_budget_usd) → never retry.
              const retryable = status === 'error_budget' ? false : c.retryable;
              result.error = error;
              result.errorCategory = c.category;
              result.retryable = retryable;
              yield { type: 'turn_failed', error, category: c.category, at: nowIso() };
            }
            break;
          }
          default:
            break;
        }
        // Re-arm AFTER processing: a tool_use suspends the timer; the closing tool_result rearms it.
        armIdle();
      }
    } catch (e) {
      const error = timedOut
        ? `claude-sdk turn exceeded timeout of ${timeoutMs}ms`
        : idledOut
          ? `no agent activity for ${idleMs}ms (idle watchdog)`
          : e instanceof Error
            ? e.message
            : String(e);
      const c = timedOut
        ? { category: 'turn_timeout' as ErrorCategory, retryable: true }
        : idledOut
          ? { category: 'idle_timeout' as ErrorCategory, retryable: true }
          : classify({ text: error });
      result = {
        status: 'error_execution',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        error,
        errorCategory: c.category,
        retryable: c.retryable,
        ...(sessionId !== undefined ? { sessionId } : {}),
      };
      yield { type: 'turn_failed', error, category: c.category, at: nowIso() };
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (idleTimer) clearTimeout(idleTimer);
    }

    let final: RunResult = result ?? {
      status: 'error_execution',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      error: 'agent produced no result message',
      errorCategory: 'response_error',
      retryable: true,
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
    // The AskUserQuestion hook stops the run (`continue: false`); depending on the SDK build the
    // query may end without a result message or via a throw. Blocked must win over any such
    // failure shape — a park-for-operator is not a retryable error.
    if (blockedReason && final.status !== 'blocked') {
      final = {
        ...final,
        status: 'blocked',
        error: blockedReason,
      };
      delete final.errorCategory;
      delete final.retryable;
      yield { type: 'input_required', reason: blockedReason, at: nowIso() };
    }
    yield { type: 'result', result: final, at: nowIso() };
    return final;
  }
}
