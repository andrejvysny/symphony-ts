/**
 * Shared "agent needs operator input" detection, used by both backends: the SDK backend's
 * canUseTool/PreToolUse interception and the CLI stream parser's AskUserQuestion mapping.
 * The system prompt sanctions AskUserQuestion as THE blocked-signal, so the captured question
 * text becomes the blocked reason shown to the operator.
 */

/** Tools that mean "the agent needs a human decision" → surface as blocked. */
export const NEEDS_INPUT_TOOLS = new Set(['AskUserQuestion']);

export function baseToolName(name: string): string {
  // mcp tools look like mcp__server__tool; take the trailing segment.
  const parts = name.split('__');
  return parts[parts.length - 1] ?? name;
}

/**
 * The agent's question(s) from an AskUserQuestion input, so the blocked reason carries WHAT the
 * agent needs (shown to the operator on the blocked ticket) instead of just the tool name.
 */
export function extractQuestionText(input: unknown): string | undefined {
  const qs = (input as { questions?: Array<{ question?: unknown }> } | undefined)?.questions;
  if (!Array.isArray(qs)) return undefined;
  const text = qs
    .map((q) => q?.question)
    .filter((q): q is string => typeof q === 'string' && q.length > 0)
    .join(' | ');
  return text.length > 0 ? text.slice(0, 700) : undefined;
}

export function blockedReasonFor(toolName: string, input: unknown): string {
  const q = extractQuestionText(input);
  return q ? `agent needs operator input: ${q}` : `agent requested operator input via ${toolName}`;
}
