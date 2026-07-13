import type { AgentEvent } from '../../backend.js';
import { baseToolName, blockedReasonFor, NEEDS_INPUT_TOOLS } from '../../needs-input.js';
import { at, contentBlocks, type ParseCtx } from './common.js';

/** Parse one `claude -p --output-format stream-json` JSONL object. */
export function parseClaudeStreamJson(json: unknown, ctx: ParseCtx): AgentEvent[] {
  const msg = json as Record<string, unknown>;
  const out: AgentEvent[] = [];

  switch (msg['type']) {
    case 'system': {
      if (msg['subtype'] === 'init' && typeof msg['session_id'] === 'string') {
        ctx.sessionId = msg['session_id'];
        out.push({ type: 'session_started', sessionId: msg['session_id'], at: at() });
      }
      break;
    }
    case 'stream_event': {
      // Only present with --include-partial-messages (O4). Emit live text deltas; the assistant
      // wrapper that follows will be skipped for text so we don't double-emit (ctx.streamedText).
      const ev = msg['event'] as Record<string, unknown> | undefined;
      if (ev?.['type'] === 'content_block_delta') {
        const delta = ev['delta'] as Record<string, unknown> | undefined;
        if (delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string') {
          ctx.streamedText = true;
          out.push({ type: 'text_delta', text: delta['text'], at: at() });
        }
      }
      break;
    }
    case 'assistant': {
      for (const b of contentBlocks(msg['message'])) {
        if (b.type === 'text' && b.text) {
          // Skip if partial deltas already streamed this message's text (avoid duplication).
          if (!ctx.streamedText) out.push({ type: 'text_delta', text: b.text, at: at() });
        } else if (b.type === 'tool_use') {
          out.push({
            type: 'tool_use',
            toolName: b.name ?? 'unknown',
            toolUseId: b.id ?? '',
            input: b.input,
            at: at(),
          });
          // The sanctioned blocked-signal (system-prompt <blocked>): the CLI denies the tool
          // itself in -p mode, so map the CALL to input_required — resultFromEvents then parks
          // the run as blocked with the question text, matching the SDK backend's interception.
          if (b.name !== undefined && NEEDS_INPUT_TOOLS.has(baseToolName(b.name))) {
            out.push({
              type: 'input_required',
              reason: blockedReasonFor(b.name, b.input),
              at: at(),
            });
          }
        }
      }
      // Reset for the next assistant message's delta/wrapper pairing.
      ctx.streamedText = false;
      break;
    }
    case 'user': {
      for (const b of contentBlocks(msg['message'])) {
        if (b.type === 'tool_result')
          out.push({
            type: 'tool_result',
            toolUseId: b.tool_use_id ?? '',
            isError: b.is_error === true,
            content: b.content,
            at: at(),
          });
      }
      break;
    }
    case 'result': {
      const usage = msg['usage'] as
        | {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          }
        | undefined;
      const input = usage?.input_tokens ?? 0;
      const output = usage?.output_tokens ?? 0;
      out.push({
        type: 'usage',
        inputTokens: input,
        outputTokens: output,
        totalTokens: input + output,
        cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
        cacheCreationTokens: usage?.cache_creation_input_tokens ?? 0,
        ...(typeof msg['total_cost_usd'] === 'number' ? { costUsd: msg['total_cost_usd'] } : {}),
        absolute: true,
        at: at(),
      });
      if (msg['subtype'] === 'success') out.push({ type: 'turn_completed', at: at() });
      else {
        const errs = msg['errors'];
        const error = Array.isArray(errs) ? errs.join('; ') : String(msg['subtype'] ?? 'error');
        out.push({ type: 'turn_failed', error, at: at() });
      }
      break;
    }
    default:
      break;
  }
  return out;
}
