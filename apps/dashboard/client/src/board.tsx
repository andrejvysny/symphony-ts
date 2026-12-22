import { useMemo, useState } from 'preact/hooks';
import type {
  BoardData,
  BoardIssueDTO,
  BoardStateDTO,
  PipelineOverview,
  RuntimeInfo,
  SessionInfo,
  SnapshotBlocked,
  SnapshotRetry,
} from './api.js';
import { gateProgress, liveFor, stepName, type Placed } from './pipeline-model.js';
import {
  dur,
  eta,
  isTerminalState,
  LiveDot,
  priorityLabel,
  relTime,
  secondsSince,
} from './util.js';

/** Live signals joined onto board issues by issue_id. */
export interface Live {
  sessions: Map<string, SessionInfo>;
  blocked: Map<string, SnapshotBlocked>;
  retry: Map<string, SnapshotRetry>;
  meta: RuntimeInfo | null;
  pipeline: PipelineOverview | null;
  /** Where each ticket stands. */
  placed: Map<string, Placed>;
  now: number;
}

interface CardActions {
  onMove: (issueId: string, stateId: string) => void;
  onOpen: (issue: BoardIssueDTO) => void;
  onUnblock: (issueId: string) => void;
  /** A ticket id (implementer) or a stage key. */
  onOpenAgent: (key: string) => void;
  /** Hand a backlog ticket to the implementer. */
  onAssign: (issue: BoardIssueDTO) => void;
  /** Merge and close a ticket that waits for the operator. */
  onAccept: (issue: BoardIssueDTO) => void;
  onHover: (issueId: string | null) => void;
}

/** Does a ticket match what was typed? Every word has to appear somewhere. */
export function matches(issue: BoardIssueDTO, query: string): boolean {
  const text = [issue.identifier, issue.title, issue.type ?? '', ...issue.labels]
    .join(' ')
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((w) => text.includes(w));
}

export function Board(
  props: {
    board: BoardData;
    live: Live;
    /** Only tickets matching this, and only those waiting for the operator. */
    query: string;
    onlyYou: boolean;
    onAdd: (stateId: string) => void;
  } & CardActions,
) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [dragging, setDragging] = useState(false);
  // Visible lanes = backlog + active + review (from runtime config). Done (completed) collapses to a
  // rail; Cancelled — and any legacy non-lane state like Rework/Merging — is hidden from the board.
  const meta = props.live.meta;
  const laneNames = meta
    ? new Set([meta.backlog_state, ...meta.active_states, meta.review_state].filter(Boolean))
    : null;
  const isLane = (s: BoardStateDTO) => (laneNames ? laneNames.has(s.name) : !isTerminalState(s));
  const lanes = props.board.states.filter((s) => isLane(s) && !isTerminalState(s));
  const rails = props.board.states.filter((s) => s.type === 'completed');
  const filtering = props.query.trim() !== '' || props.onlyYou;
  // Something searched for may well be finished, so a search opens the rails that contain it.
  const issuesIn = useMemo(() => {
    const m = new Map<string, BoardIssueDTO[]>();
    for (const [name, list] of Object.entries(props.board.columns))
      m.set(
        name,
        list.filter(
          (i) =>
            matches(i, props.query) &&
            (!props.onlyYou || props.live.placed.get(i.id)?.at.state === 'you'),
        ),
      );
    return (name: string) => m.get(name) ?? [];
  }, [props.board, props.query, props.onlyYou, props.live.placed]);
  const isOpen = (s: BoardStateDTO) =>
    expanded.has(s.id) || (filtering && issuesIn(s.name).length > 0);
  const toggle = (id: string) =>
    setExpanded((e) => {
      const next = new Set(e);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  // Any column the board grouped under an unknown state name, so issues are never silently dropped.
  const known = new Set(props.board.states.map((s) => s.name));
  const extras = Object.keys(props.board.columns).filter(
    (name) => !known.has(name) && (props.board.columns[name] ?? []).length > 0,
  );
  const lane = (
    state: BoardStateDTO,
    over: { onCollapse?: () => void; droppable?: boolean } = {},
  ) => (
    <Lane
      {...props}
      key={state.id}
      state={state}
      issues={issuesIn(state.name)}
      dragging={dragging}
      filtering={filtering}
      {...over}
    />
  );

  return (
    <div
      class="board"
      data-test="board"
      onDragStart={() => setDragging(true)}
      onDragEnd={() => setDragging(false)}
      onDrop={() => setDragging(false)}
    >
      {lanes.map((s) => lane(s))}
      {rails.filter(isOpen).map((s) => lane(s, { onCollapse: () => toggle(s.id) }))}
      {extras.map((name) =>
        lane({ id: name, name, type: 'unstarted', position: 999 }, { droppable: false }),
      )}
      {rails.some((s) => !isOpen(s)) && (
        <div class="rails">
          {rails
            .filter((s) => !isOpen(s))
            .map((s) => (
              <button
                key={s.id}
                class="rail done"
                data-test={`rail-${s.name}`}
                title={`Show ${s.name}`}
                onClick={() => toggle(s.id)}
              >
                <span class="n">{(props.board.columns[s.name] ?? []).length}</span>
                <span class="lbl">{s.name}</span>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

function Lane(
  props: {
    state: BoardStateDTO;
    issues: BoardIssueDTO[];
    live: Live;
    dragging: boolean;
    filtering: boolean;
    onAdd: (stateId: string) => void;
    onCollapse?: () => void;
    droppable?: boolean;
  } & CardActions,
) {
  const [over, setOver] = useState(false);
  const { state, live } = props;
  const meta = live.meta;
  const hasRunning = props.issues.some((i) => live.placed.get(i.id)?.at.state === 'live');
  const empty = props.issues.length === 0;
  const droppable = props.droppable !== false;
  const isBacklog = state.name === meta?.backlog_state;
  const isEntry = state.name === meta?.active_states[0];
  const hint = isBacklog
    ? 'Tickets nobody works on yet.'
    : isEntry
      ? 'Drop a ticket here to assign it to an agent.'
      : state.name === meta?.review_state
        ? 'Finished work is checked and reviewed here.'
        : state.name === meta?.in_progress_state
          ? 'What agents are implementing.'
          : '';

  return (
    <section
      class={`lane${empty && !props.dragging ? ' slim' : ''}`}
      data-test={`col-${state.name}`}
      aria-label={state.name}
    >
      <div class="lane-head">
        <h2 class={`name${hasRunning ? ' hot' : ''}`}>
          {hasRunning ? <LiveDot /> : <span class="swatch" style={swatch(state)} />}
          <span>{state.name}</span>
          <span class="lane-count">{props.issues.length}</span>
        </h2>
        <span class="lane-tools">
          {(isBacklog || isEntry) && (
            <button
              class="lane-btn"
              data-test="add-card"
              title={isEntry ? 'New ticket, assigned at once' : `New ticket in ${state.name}`}
              aria-label={`New ticket in ${state.name}`}
              onClick={() => props.onAdd(state.id)}
            >
              +
            </button>
          )}
          {props.onCollapse && (
            <button class="lane-btn" title="Collapse" onClick={props.onCollapse}>
              ⟨
            </button>
          )}
        </span>
      </div>
      <div
        class={`lane-body${over ? ' dragover' : ''}`}
        onDragOver={(e) => {
          if (!droppable) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          if (!droppable) return;
          e.preventDefault();
          setOver(false);
          const id = e.dataTransfer?.getData('text/plain');
          if (id) props.onMove(id, state.id);
        }}
      >
        {props.dragging && isEntry && <div class="drop-hint">Drop to assign to an agent</div>}
        {props.issues.map((i) => (
          <Card key={i.id} issue={i} {...props} />
        ))}
        {empty && !props.dragging && (
          <p class="lane-hint">{props.filtering ? 'No match here.' : hint}</p>
        )}
      </div>
    </section>
  );
}

function swatch(s: BoardStateDTO) {
  return s.color ? `background:${s.color}` : '';
}

const PLAN_BADGE: Record<string, string> = {
  queued: 'plan queued',
  planning: 'planning…',
  awaiting_input: 'plan needs input',
  ready: 'plan ready',
  approved: 'plan approved',
  failed: 'plan failed',
};

function Card(props: { issue: BoardIssueDTO; live: Live } & CardActions) {
  const i = props.issue;
  const { live } = props;
  const session = live.sessions.get(i.id);
  const retry = live.retry.get(i.id);
  const at = live.placed.get(i.id)?.at;
  const isBacklog = !!live.meta && i.state === live.meta.backlog_state;
  const stages = liveFor(live.pipeline, i.id);
  const inReview = i.state === live.meta?.review_state;
  const prio = priorityLabel(i.priority);
  // `rework` is a state of its own (see the note), not a label somebody chose.
  const labels = i.labels.filter((l) => l !== 'rework').slice(0, 3);
  const accept = inReview && at?.state === 'you' && !i.held;
  const reworks = i.pipeline?.reworks ?? 0;

  const act = (fn: () => void) => (e: Event) => {
    e.stopPropagation();
    fn();
  };

  return (
    <article
      class={`card ${at?.state ?? 'rest'}`}
      data-test="card"
      data-issue={i.id}
      draggable
      tabIndex={0}
      aria-label={`${i.identifier} ${i.title}`}
      onClick={() => props.onOpen(i)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) props.onOpen(i);
      }}
      onMouseEnter={() => props.onHover(i.id)}
      onMouseLeave={() => props.onHover(null)}
      onDragStart={(e) => e.dataTransfer?.setData('text/plain', i.id)}
    >
      <div class="card-top">
        <span class="card-id">{i.identifier}</span>
        {i.rank !== null && (
          <span class="tag2" title="Position in the dispatch order">
            #{i.rank + 1}
          </span>
        )}
        <span class="fill" />
        {reworks > 0 && (
          <span class="tag2 warn" title={`Sent back with findings ${reworks}×`}>
            attempt {i.pipeline!.round}
          </span>
        )}
        {prio && <span class={`tag2 prio-${i.priority}`}>{prio}</span>}
      </div>
      <span class="card-title">{i.title}</span>

      {i.pipeline && live.pipeline && !isBacklog && (inReview || reworks > 0) && (
        <Steps issue={i} overview={live.pipeline} />
      )}

      {session && (
        <button
          class="card-live"
          title="Watch the implementer"
          onClick={act(() => props.onOpenAgent(i.id))}
        >
          <LiveDot />
          <span class="what">{session.last_action ?? 'Starting…'}</span>
          <span class="t">{dur(secondsSince(session.started_at, live.now))}</span>
        </button>
      )}
      {stages.map((s) => (
        <button
          key={s.key}
          class="card-live"
          title="Watch it work"
          onClick={act(() => props.onOpenAgent(s.key))}
        >
          <LiveDot />
          <span class="what">{stepName(s.step, live.pipeline!.agents)}</span>
          <span class="t">{dur(secondsSince(s.startedAt, live.now))}</span>
        </button>
      ))}

      {at && (at.state === 'you' || at.state === 'queued') && (
        <p class={`card-note ${at.state}`}>
          {i.status === 'blocked'
            ? (live.blocked.get(i.id)?.reason ?? at.note)
            : i.status === 'retrying' && retry
              ? `Attempt ${retry.attempt} starts in ${eta(retry.due_at, live.now)}`
              : at.note}
        </p>
      )}

      {(isBacklog || accept || i.status === 'blocked') && (
        <div class="card-actions">
          {isBacklog && (
            <button
              class="btn xs"
              data-test="assign"
              title="Hand this ticket to an agent to implement"
              onClick={act(() => props.onAssign(i))}
            >
              Assign to agent
            </button>
          )}
          {accept && (
            <button
              class="btn xs primary"
              data-test="card-accept"
              title="Merge the work and close the ticket"
              onClick={act(() => props.onAccept(i))}
            >
              Accept
            </button>
          )}
          {i.status === 'blocked' && (
            <button class="btn xs" data-test="unblock" onClick={act(() => props.onUnblock(i.id))}>
              Unblock
            </button>
          )}
          {isBacklog && i.plan_status && (
            <span class={`plan-badge ${i.plan_status}`}>{PLAN_BADGE[i.plan_status]}</span>
          )}
        </div>
      )}

      {(labels.length > 0 || i.type) && (
        <div class="card-meta">
          {i.type && <span>{i.type}</span>}
          {labels.map((l) => (
            <span key={l}>{l}</span>
          ))}
          <span class="fill" />
          <span>{relTime(i.updatedAt ?? i.createdAt)}</span>
        </div>
      )}
    </article>
  );
}

const STEP_TEXT = {
  live: 'at work',
  todo: 'not yet',
  passed: 'passed',
  failed: 'rejected',
  error: 'could not finish',
  skipped: 'skipped',
} as const;

/** The checks of the current attempt as a row of small bars. */
function Steps(props: { issue: BoardIssueDTO; overview: PipelineOverview }) {
  const steps = gateProgress(props.issue, props.overview);
  const text = steps
    .map((s) => `${stepName(s.step, props.overview.agents)}: ${STEP_TEXT[s.state]}`)
    .join('\n');
  return (
    <div class="steps" role="img" aria-label={text.replaceAll('\n', ', ')} title={text}>
      {steps.map((s) => (
        <i key={s.step} class={s.state} />
      ))}
    </div>
  );
}
