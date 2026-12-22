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
import { classify, isPermanentCategory } from '../failure-classification.js';
import { resolveBinary } from '../cli-stream-json/detect.js';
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

/** Built-in tools that write to the tree; a `permissionMode: 'plan'` run must never get one approved. */
const MUTATING_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/**
 * Why a tool call is refused in a read-only (`plan`) run, or null when it may proceed. In plan mode
 * Claude Code auto-approves what it can prove read-only and routes everything ELSE to `canUseTool`,
 * so a blanket "allow" there would silently turn plan mode into a write-capable run.
 */
function readOnlyDenial(toolName: string): string | null {
  if (MUTATING_TOOLS.has(toolName))
    return 'This is a read-only run: files must not be created or modified.';
  if (toolName === 'Bash' || toolName === 'PowerShell')
    return 'This is a read-only run and this command could not be verified as read-only. Use Read/Grep/Glob, or a simpler read-only command.';
  if (toolName === 'ExitPlanMode')
    return 'This run stays read-only. Deliver your result with the symphony submission tool, then stop.';
  return null;
}

/** Structured API-error labels on assistant messages → our taxonomy (text matching is the fallback). */
const API_ERROR_CATEGORY: Record<string, ErrorCategory> = {
  authentication_failed: 'auth_required',
  oauth_org_not_allowed: 'auth_required',
  account_on_hold: 'auth_required',
  verification_required: 'auth_required',
  cloud_credential_error: 'auth_required',
  billing_error: 'auth_required',
  rate_limit: 'rate_limited',
  overloaded: 'upstream_unavailable',
  server_error: 'upstream_unavailable',
};

/** `resetsAt` is epoch seconds on the wire; tolerate milliseconds. */
function toEpochMs(resetsAt: number): number {
  return resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
}

interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/**
 * Token totals for one query. `usage` covers the MAIN loop only; `modelUsage` also counts subagents
 * and internal calls, so prefer it — a run that fans out to subagents is otherwise undercounted.
 */
function usageTotals(msg: { usage?: unknown; modelUsage?: unknown }): UsageTotals {
  const perModel = Object.values(
    (msg.modelUsage ?? {}) as Record<
      string,
      {
        inputTokens?: number;
        outputTokens?: number;
        cacheReadInputTokens?: number;
        cacheCreationInputTokens?: number;
      }
    >,
  );
  if (perModel.length > 0) {
    const sum = (f: (m: (typeof perModel)[number]) => number | undefined): number =>
      perModel.reduce((n, m) => n + (f(m) ?? 0), 0);
    return {
      inputTokens: sum((m) => m.inputTokens),
      outputTokens: sum((m) => m.outputTokens),
      cacheReadTokens: sum((m) => m.cacheReadInputTokens),
      cacheCreationTokens: sum((m) => m.cacheCreationInputTokens),
    };
  }
  const u = (msg.usage ?? {}) as Record<string, number | undefined>;
  return {
    inputTokens: u['input_tokens'] ?? 0,
    outputTokens: u['output_tokens'] ?? 0,
    cacheReadTokens: u['cache_read_input_tokens'] ?? 0,
    cacheCreationTokens: u['cache_creation_input_tokens'] ?? 0,
  };
}

export interface ClaudeCodeSdkBackendOptions {
  /** Claude Code binary (name on PATH or a path). Default: the installed `claude`. */
  command?: string;
}

/**
 * Drives local Claude Code via the Agent SDK `query()`. Normalizes SDK messages
 * into the shared AgentEvent vocabulary. One `run()` call = one turn.
 */
export class ClaudeCodeSdkBackend implements CodingAgentBackend {
  readonly kind = 'claude-sdk';
  private readonly command: string;

  constructor(opts: ClaudeCodeSdkBackendOptions = {}) {
    this.command = opts.command ?? 'claude';
  }

  async *run(opts: RunOptions): AsyncGenerator<AgentEvent, RunResult, void> {
    const ac = new AbortController();
    if (opts.signal) {
      if (opts.signal.aborted) ac.abort();
      else opts.signal.addEventListener('abort', () => ac.abort(), { once: true });
    }

    // Run the operator's INSTALLED Claude Code. Left unset, the SDK silently launches the copy bundled
    // with the npm package — a different version from the one detection probes and the operator updates.
    const executable = await resolveBinary(this.command);
    const permissionMode = opts.permissionMode ?? 'bypassPermissions';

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
      const denial = permissionMode === 'plan' ? readOnlyDenial(toolName) : null;
      if (denial !== null) return { behavior: 'deny', message: denial };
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

    const options: Options = {
      cwd: opts.cwd,
      ...(executable !== null ? { pathToClaudeCodeExecutable: executable } : {}),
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
    if (opts.sandbox !== undefined)
      options.sandbox = opts.sandbox as NonNullable<Options['sandbox']>;
    if (opts.effort !== undefined) options.effort = opts.effort;
    if (opts.thinking !== undefined)
      options.thinking = opts.thinking === 'adaptive' ? { type: 'adaptive' } : { type: 'disabled' };
    // Extra env (e.g. CLAUDE_CONFIG_DIR to select a Claude account). The SDK REPLACES the subprocess
    // env when `env` is set, so spread process.env first — otherwise PATH/HOME are lost.
    if (opts.env !== undefined && Object.keys(opts.env).length > 0)
      options.env = { ...(process.env as Record<string, string>), ...opts.env };

    let sessionId: string | undefined;
    let result: RunResult | undefined;
    // The last API error label + a rejected usage window, reported out-of-band from the result.
    let apiError: ErrorCategory | undefined;
    let limitResetsAt: number | undefined;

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
          case 'rate_limit_event': {
            const info = msg.rate_limit_info;
            if (info.status === 'rejected' && info.resetsAt !== undefined && !info.isUsingOverage)
              limitResetsAt = toEpochMs(info.resetsAt);
            else if (info.status !== 'rejected') limitResetsAt = undefined;
            break;
          }
          case 'assistant': {
            // A later healthy message means Claude Code recovered from an earlier API error itself.
            apiError = msg.error !== undefined ? API_ERROR_CATEGORY[msg.error] : undefined;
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
            // Cache tokens are the bulk of real input volume on agentic runs — report them
            // separately (NOT folded into inputTokens) so accounting reflects true throughput.
            const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } =
              usageTotals(msg);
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
            // `subtype: 'success'` only means the loop ended normally: when the API refused the last
            // request (expired login, usage limit, outage) it still says 'success' with is_error set.
            const failedSuccess = msg.subtype === 'success' && msg.is_error === true;
            const status: AgentRunStatus = blockedReason
              ? 'blocked'
              : failedSuccess
                ? 'error_execution'
                : mapSubtype(msg.subtype);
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
            } else if (msg.subtype === 'success' && !failedSuccess) {
              yield { type: 'turn_completed', at: nowIso() };
            } else {
              const error =
                (msg.subtype === 'success' ? msg.result : msg.errors?.join('; ')) || msg.subtype;
              const c =
                apiError !== undefined && apiError !== 'rate_limited'
                  ? { category: apiError, retryable: !isPermanentCategory(apiError) }
                  : classify({ text: error, ...(apiError ? { category: apiError } : {}) });
              // A usage window with a known reset is a WAIT, not a failure: carry the time so the
              // orchestrator resumes then instead of burning retries or blocking the ticket.
              const waits = limitResetsAt !== undefined && c.category === 'rate_limited';
              if (waits) result.retryAt = limitResetsAt!;
              // A budget stop is a hard cap (operator must raise max_budget_usd) → never retry.
              const retryable = status === 'error_budget' ? false : waits || c.retryable;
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
      // Claude Code exits non-zero after an error result, which the SDK surfaces as a throw. The
      // result already describes the failure precisely (and carries the usage) — keep it.
      if (result === undefined || timedOut || idledOut) {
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
      }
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
