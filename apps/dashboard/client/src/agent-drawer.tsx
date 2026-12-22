/** Side panel that follows one agent: its loop, its own plan, and everything it does. */

import { useEffect, useRef, useState } from 'preact/hooks';
import { useProjectApi } from './api-context.js';
import type { BoardIssueDTO, PipelineOverview, RuntimeInfo, SessionInfo } from './api.js';
import { useAgentLog, type AgentLog, type LogLine, type Phase } from './agent-log.js';
import { stepName } from './pipeline-model.js';
import { clock, dur, fmtCost, fmtTokens, secondsSince, useDrawerWidth } from './util.js';

/** `review:<agent>:<ticket>` names its agent; a plain ticket id is that ticket's implementer. */
const stageOf = (key: string): string =>
  key.match(/^(?:review|factory):([^:]+)/)?.[1] ?? 'implementer';

export function AgentDrawer(props: {
  /** A ticket id (implementer) or a stage key. */
  sessionKey: string;
  session: SessionInfo | undefined;
  issue: BoardIssueDTO | undefined;
  overview: PipelineOverview | null;
  meta: RuntimeInfo | null;
  now: number;
  onClose: () => void;
  onOpenTicket: (issue: BoardIssueDTO) => void;
  onAfterAction: () => void;
}) {
  const api = useProjectApi();
  const log = useAgentLog(props.sessionKey);
  // The session disappears when it ends, but the panel keeps showing what it did.
  const kept = useRef<SessionInfo | undefined>(undefined);
  const s = props.session;
  const endedAt = useRef(props.now);
  if (s) {
    kept.current = s;
    endedAt.current = props.now;
  }
  const last = s ?? kept.current;
  const role = last?.role ?? stageOf(props.sessionKey);
  const isReviewer = /^(review|release):/.test(props.sessionKey);
  const todos = log.todos ?? s?.todos ?? null;
  const box = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { width, handleProps } = useDrawerWidth();

  // Follow the end of the log, unless the reader scrolled up to look at something.
  useEffect(() => {
    if (box.current && following.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log]);

  // The server's stall watchdog also measures from the start until the first event.
  const stallSec = (props.meta?.stall_timeout_ms ?? 0) / 1000;
  const idleSec = secondsSince(s?.last_event_at ?? s?.started_at ?? null, props.now);
  const quiet = s !== undefined && stallSec > 0 && idleSec > stallSec / 3;

  const stop = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.terminate(props.sessionKey);
      props.onAfterAction();
      props.onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <aside
      class="drawer"
      data-test="agent-drawer"
      aria-label="Agent"
      style={{ width: `${width}px` }}
    >
      <div class="drawer-resize" data-test="drawer-resize" {...handleProps} />
      <header class="drawer-head">
        <div class="row">
          <b class="drawer-role">{stepName(role, props.overview?.agents ?? [])}</b>
          <span class={`tag2 ${s ? 'live' : ''}`}>{s ? 'working' : 'finished'}</span>
          <span class="fill" />
          <button
            class="iconbtn"
            data-test="drawer-close"
            aria-label="Close"
            title="Close (Esc)"
            onClick={props.onClose}
          >
            ×
          </button>
        </div>
        {props.issue ? (
          <button class="drawer-ticket" onClick={() => props.onOpenTicket(props.issue!)}>
            <span class="card-id">{props.issue.identifier}</span> {props.issue.title}
          </button>
        ) : (
          <span class="drawer-ticket">{last?.issue_identifier}</span>
        )}
      </header>

      <AgentLoop log={log} running={s !== undefined} reviewer={role !== 'implementer'} />

      {last && (
        <dl class="facts">
          <div>
            <dt>Time</dt>
            <dd>{dur(secondsSince(last.started_at, s ? props.now : endedAt.current))}</dd>
          </div>
          {/* Reported at the end of each prompt, so there is nothing to show at first. */}
          {last.tokens.total_tokens > 0 && (
            <div
              title={`Cache read ${fmtTokens(last.tokens.cache_read_tokens)}, cache write ${fmtTokens(last.tokens.cache_creation_tokens)}`}
            >
              <dt>Tokens</dt>
              <dd>{fmtTokens(last.tokens.total_tokens)}</dd>
            </div>
          )}
          {fmtCost(last.tokens.cost_usd) && (
            <div>
              <dt>Cost</dt>
              <dd>{fmtCost(last.tokens.cost_usd)}</dd>
            </div>
          )}
          {s && (
            <div
              class={quiet ? 'warn' : ''}
              title="It is stopped and retried when silent for too long"
            >
              <dt>Last sign of life</dt>
              <dd>{dur(idleSec)} ago</dd>
            </div>
          )}
        </dl>
      )}

      {todos && todos.length > 0 && (
        <section class="drawer-plan" data-test="agent-plan">
          <h3>
            Its plan{' '}
            <span>
              {todos.filter((t) => t.status === 'completed').length}/{todos.length}
            </span>
          </h3>
          <ul class="todos">
            {todos.map((t, n) => (
              <li key={n} class={`todo ${t.status}`}>
                <span class="box">
                  {t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '▸' : '○'}
                </span>
                <span class="txt">
                  {t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div
        class="drawer-log"
        ref={box}
        data-test="drawer-log"
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {log.lines.length === 0 && (
          <p class="note">{s ? 'Waiting for its first step…' : 'This session has ended.'}</p>
        )}
        {log.lines.map((l, n) => (
          <Line key={n} line={l} />
        ))}
      </div>

      {s?.tmux_session && (
        <code class="drawer-tmux" title="Attach from a terminal">
          tmux attach -t {s.tmux_session}
        </code>
      )}
      {err && <div class="err-banner">⚠ {err}</div>}
      {s && (
        <footer class="drawer-actions">
          <button
            class="btn danger block"
            data-test="drawer-abort"
            disabled={busy}
            title={
              isReviewer
                ? 'Go on without its judgement'
                : 'Stop it. The ticket is held until you release it.'
            }
            onClick={() => void stop()}
          >
            {busy ? 'Stopping…' : isReviewer ? 'Skip this agent' : 'Stop agent'}
          </button>
        </footer>
      )}
    </aside>
  );
}

function Line(props: { line: LogLine }) {
  const l = props.line;
  if (l.kind !== 'tool') return <p class={l.kind}>{l.text.trim()}</p>;
  const sec = l.endAt ? Math.round((Date.parse(l.endAt) - Date.parse(l.at)) / 1000) : 0;
  return (
    <div class={`tool${l.ok === undefined ? ' open' : l.ok ? '' : ' bad'}`} title={clock(l.at)}>
      <b>{l.text}</b>
      <span class="d">{l.detail}</span>
      {l.ok === false && <span class="e">failed</span>}
      {sec > 1 && <span class="t">{dur(sec)}</span>}
    </div>
  );
}

const LOOP: Array<{ phase: Phase; name: string; x: number }> = [
  { phase: 'think', name: 'Think', x: 118 },
  { phase: 'act', name: 'Use a tool', x: 228 },
  { phase: 'observe', name: 'Read result', x: 338 },
];

/** How an agent works, live: it thinks, uses a tool, reads the result, and repeats until done. */
export function AgentLoop(props: { log: AgentLog; running: boolean; reviewer: boolean }) {
  const { log, running } = props;
  const phase = running && log.phase === 'done' ? 'think' : log.phase;
  const calls = log.tools.reduce((n, t) => n + t.count, 0);
  const current = log.lines.findLast((l) => l.kind === 'tool');
  const max = log.tools[0]?.count ?? 1;
  const ended = !running || phase === 'failed';
  const label = ended ? 'The agent has finished' : `The agent is at: ${phase}`;
  const node = (x: number, name: string, on: boolean, w = 88) => (
    <g class={`ln${on ? ' on' : ''}`} transform={`translate(${x - w / 2} 14)`}>
      <rect width={w} height="30" rx="7" />
      <text x={w / 2} y="19" text-anchor="middle">
        {name}
      </text>
    </g>
  );
  return (
    <section class="loop" data-test="agent-loop" data-phase={ended ? 'done' : phase}>
      <svg viewBox="0 0 456 84" role="img" aria-label={label}>
        <path class="le" d="M56 29H69" marker-end="url(#loop-tip)" />
        <path
          class={`le${!ended && phase === 'act' ? ' on' : ''}`}
          d="M162 29H179"
          marker-end="url(#loop-tip)"
        />
        <path
          class={`le${!ended && phase === 'observe' ? ' on' : ''}`}
          d="M272 29H289"
          marker-end="url(#loop-tip)"
        />
        <path class={`le${ended ? ' on' : ''}`} d="M382 29H395" marker-end="url(#loop-tip)" />
        <path
          class={`le${!ended && calls > 0 && phase === 'think' ? ' on' : ''}`}
          d="M338 44V58q0 8 -8 8H126q-8 0 -8 -8V49"
          marker-end="url(#loop-tip)"
        />
        <defs>
          <marker
            id="loop-tip"
            viewBox="0 0 6 6"
            refX="4"
            refY="3"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path d="M0 0L6 3L0 6z" />
          </marker>
        </defs>
        {node(30, 'Task', !ended && phase === 'start', 52)}
        {LOOP.map((l) => node(l.x, l.name, !ended && phase === l.phase))}
        {node(426, props.reviewer ? 'Verdict' : 'Done', ended, 56)}
        <text class="lc" x="228" y="66" text-anchor="middle" dominant-baseline="middle">
          {calls === 0
            ? 'repeats until it is done'
            : `${calls} step${calls === 1 ? '' : 's'} so far`}
        </text>
      </svg>
      {!ended && current && phase !== 'think' && (
        <p class="loop-now">
          <b>{current.text}</b> {current.detail}
        </p>
      )}
      {log.tools.length > 0 && (
        <ul class="tools" aria-label="Tools used">
          {log.tools.slice(0, 6).map((t) => (
            <li key={t.name}>
              <span>{t.name}</span>
              <i style={`width:${Math.max(4, (t.count / max) * 100)}%`} />
              <b>{t.count}</b>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
