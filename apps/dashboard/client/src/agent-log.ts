/** The live event stream of one agent session, folded into what the drawer shows. */

import { useEffect, useState } from 'preact/hooks';
import { useProjectApi } from './api-context.js';
import type { TodoItem } from './api.js';

/** Where the agent is in its loop. */
export type Phase = 'start' | 'think' | 'act' | 'observe' | 'done' | 'failed';

export interface LogLine {
  kind: 'text' | 'tool' | 'error' | 'note';
  text: string;
  /** What the tool was given, e.g. a path or a command. */
  detail?: string;
  toolUseId?: string;
  /** Set once the tool answered. */
  ok?: boolean;
  at: string;
  /** When the tool answered. */
  endAt?: string;
}

export interface AgentLog {
  lines: LogLine[];
  todos: TodoItem[] | null;
  phase: Phase;
  /** Calls per tool, most used first. */
  tools: Array<{ name: string; count: number }>;
}

export const EMPTY: AgentLog = { lines: [], todos: null, phase: 'start', tools: [] };
const MAX_LINES = 400;

interface RawEvent {
  type: string;
  text?: string;
  toolName?: string;
  toolUseId?: string;
  input?: unknown;
  isError?: boolean;
  error?: string;
  reason?: string;
  at?: string;
}

/** Normalize a TodoWrite tool input into todo items (null if it isn't a todo payload). */
export function parseTodos(input: unknown): TodoItem[] | null {
  if (input === null || typeof input !== 'object') return null;
  // `todos` arrives either as an array or as a JSON-encoded string — accept both.
  let raw = (input as { todos?: unknown }).todos;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(raw)) return null;
  const out: TodoItem[] = [];
  for (const t of raw) {
    if (t === null || typeof t !== 'object') continue;
    const o = t as Record<string, unknown>;
    if (typeof o['content'] !== 'string' || o['content'].trim() === '') continue;
    const status =
      o['status'] === 'in_progress' || o['status'] === 'completed' ? o['status'] : 'pending';
    out.push({
      content: o['content'],
      status,
      ...(typeof o['activeForm'] === 'string' ? { activeForm: o['activeForm'] } : {}),
    });
  }
  return out.length > 0 ? out : null;
}

/** `mcp__symphony__symphony_submit_review` → `submit review`. */
export function toolLabel(name: string): string {
  const own = /^mcp__\w+?__(?:symphony_|tracker_)?(.+)$/.exec(name);
  return own ? own[1]!.replaceAll('_', ' ') : name;
}

/** The one argument that says what a tool call is about. */
export function toolDetail(input: unknown): string {
  if (input === null || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  for (const k of [
    'command',
    'file_path',
    'path',
    'pattern',
    'query',
    'url',
    'description',
    'title',
    'state',
    'summary',
  ]) {
    const v = o[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim().split('\n')[0]!.slice(0, 200);
  }
  return '';
}

/** Fold one event into the log. Text arrives in small pieces; they join the paragraph before them. */
export function reduceLog(log: AgentLog, ev: RawEvent): AgentLog {
  const at = ev.at ?? '';
  const add = (line: LogLine, over: Partial<AgentLog>): AgentLog => ({
    ...log,
    lines: [...log.lines.slice(-(MAX_LINES - 1)), line],
    ...over,
  });
  switch (ev.type) {
    case 'session_started':
      return { ...log, phase: 'think' };
    case 'text_delta': {
      const text = ev.text ?? '';
      const last = log.lines.at(-1);
      if (last?.kind === 'text')
        return {
          ...log,
          phase: 'think',
          lines: [...log.lines.slice(0, -1), { ...last, text: last.text + text }],
        };
      return text.trim() === '' ? log : add({ kind: 'text', text, at }, { phase: 'think' });
    }
    case 'tool_use': {
      const name = toolLabel(ev.toolName ?? 'tool');
      const count = (log.tools.find((t) => t.name === name)?.count ?? 0) + 1;
      const tools = [...log.tools.filter((t) => t.name !== name), { name, count }].sort(
        (a, b) => b.count - a.count,
      );
      const todos = ev.toolName === 'TodoWrite' ? parseTodos(ev.input) : null;
      const detail = toolDetail(ev.input);
      return add(
        {
          kind: 'tool',
          text: name,
          at,
          ...(detail ? { detail } : {}),
          ...(ev.toolUseId ? { toolUseId: ev.toolUseId } : {}),
        },
        { phase: 'act', tools, ...(todos ? { todos } : {}) },
      );
    }
    case 'tool_result':
      return {
        ...log,
        phase: 'observe',
        lines: log.lines.map((l) =>
          l.toolUseId !== undefined && l.toolUseId === ev.toolUseId
            ? { ...l, ok: ev.isError !== true, endAt: at }
            : l,
        ),
      };
    case 'turn_completed':
      return { ...log, phase: 'done' };
    case 'turn_failed':
      return add({ kind: 'error', text: ev.error ?? 'The turn failed', at }, { phase: 'failed' });
    case 'input_required':
      return add({ kind: 'note', text: `Needs you: ${ev.reason ?? ''}`, at }, { phase: 'done' });
    default:
      return log;
  }
}

/**
 * Follow a session. The server replays what it has buffered on every connect, so a reconnect starts
 * from an empty log. `api.projectId` is in the deps: a session id means nothing in another project.
 */
export function useAgentLog(key: string): AgentLog {
  const api = useProjectApi();
  const [log, setLog] = useState<AgentLog>(EMPTY);
  useEffect(() => {
    setLog(EMPTY);
    const es = api.logStream(key);
    es.onopen = () => setLog(EMPTY);
    es.onmessage = (m) => {
      try {
        const ev = JSON.parse(m.data as string) as RawEvent;
        setLog((l) => reduceLog(l, ev));
      } catch {
        /* ignore malformed frame */
      }
    };
    return () => es.close();
  }, [key, api, api.projectId]);
  return log;
}
