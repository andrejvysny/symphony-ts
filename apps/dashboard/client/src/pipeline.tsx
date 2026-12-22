/**
 * The live pipeline diagram: what happens to a ticket after it is assigned, which agents take part,
 * and where every ticket is right now. It is also the control for it: each optional agent has its
 * switch where it acts.
 */

import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  BoardIssueDTO,
  PipelineAgentInfo,
  PipelineOverview,
  PipelinePatch,
  SessionInfo,
} from './api.js';
import { gateProgress, liveFor, type Lane, type Placed, type StepState } from './pipeline-model.js';
import { Switch } from './switch.js';
import { fmtCost } from './util.js';

const COLLAPSED_KEY = 'symphony.pipelineCollapsed';

export interface PipelineViewProps {
  overview: PipelineOverview;
  placed: Map<string, Placed>;
  sessions: Map<string, SessionInfo>;
  /** The ticket whose own path is shown instead of the overall picture. */
  focusId: string | null;
  onFocus: (issueId: string | null) => void;
  onOpenTicket: (issue: BoardIssueDTO) => void;
  /** Live view of a session: a ticket id (implementer) or a stage key. */
  onOpenAgent: (key: string) => void;
  onPatch: (patch: PipelinePatch) => void;
  /** Open the agent roster, at one agent or at the settings. */
  onConfigure: (agentId: string | null) => void;
}

export function PipelineView(props: PipelineViewProps) {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      const saved = localStorage.getItem(COLLAPSED_KEY);
      // On a phone the diagram would leave no room for the tickets.
      return saved ? saved === '1' : window.innerWidth < 760;
    } catch {
      return false;
    }
  });
  const toggle = () =>
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, c ? '0' : '1');
      } catch {
        /* storage blocked */
      }
      return !c;
    });
  const { overview: o, placed } = props;
  const all = [...placed.values()];
  const working = all.filter((p) => p.at.state === 'live').length;
  const queued = all.filter((p) => p.at.state === 'queued').length;
  const m = o.metrics;

  return (
    <section class={`pipe${collapsed ? ' collapsed' : ''}`} data-test="pipeline">
      <header class="pipe-head">
        <button
          class="pipe-title"
          aria-expanded={!collapsed}
          title="Show or hide the diagram (P)"
          data-test="pipeline-toggle"
          onClick={toggle}
        >
          <span class="chev" aria-hidden="true">
            {collapsed ? '▸' : '▾'}
          </span>
          Pipeline
        </button>
        <span class="pipe-sum">
          <b class={working > 0 ? 'live' : ''}>{working} in work</b>
          <span>{queued} queued</span>
        </span>
        <span class="fill" />
        {m.merged > 0 && (
          <span class="pipe-metrics" title="Tickets merged through the pipeline">
            {m.merged} merged · {Math.round((m.firstPass / m.merged) * 100)}% first try
            {fmtCost(m.avgCostUsd) ? ` · ${fmtCost(m.avgCostUsd)} each` : ''}
          </span>
        )}
        <button class="btn ghost xs" onClick={() => props.onConfigure(null)}>
          Configure
        </button>
      </header>
      {o.unavailable ? (
        <p class="pipe-off" data-test="pipeline-unavailable">
          Checks and reviewers are off: {o.unavailable}. Finished tickets wait for your review
          instead.
        </p>
      ) : (
        !o.settings.board_tickets && (
          <p class="pipe-off">
            Board tickets skip the checks and reviewers; only factory runs use them.{' '}
            <button class="link" onClick={() => props.onPatch({ board_tickets: true })}>
              Turn on for all tickets
            </button>
          </p>
        )
      )}
      {!collapsed && <Diagram {...props} />}
    </section>
  );
}

/** SVG path between two measured boxes. */
interface Edge {
  id: string;
  d: string;
  cls: string;
  label?: { x: number; y: number; text: string };
}

const LANES: Lane[] = ['backlog', 'implement', 'check', 'review', 'merge', 'release', 'done'];
/** Room under the boxes for the two loops back. */
const LOOP_SPACE = 44;

function Diagram(props: PipelineViewProps) {
  const { overview: o, placed } = props;
  const s = o.settings;
  const root = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<Edge[]>([]);

  const byLane = useMemo(() => {
    const m = new Map<Lane, Placed[]>(LANES.map((l) => [l, []]));
    for (const p of placed.values()) m.get(p.at.lane)!.push(p);
    return m;
  }, [placed]);
  const at = (l: Lane) => byLane.get(l)!;
  const focus = props.focusId ? placed.get(props.focusId) : undefined;
  const agent = (id: string) => o.agents.find((a) => a.id === id);
  const off = o.unavailable !== null || !s.board_tickets;
  const incident = agent('incident')?.enabled === true;
  const reworking = [...placed.values()].filter(
    (p) => p.at.lane === 'implement' && (p.issue.pipeline?.reworks ?? 0) > 0,
  ).length;

  // Which connections something is moving along: into every box with an agent at work.
  const hot = (l: Lane) => (focus ? focus.at.lane === l : at(l).some((p) => p.at.state === 'live'));
  const signature = [
    ...LANES.map((l) => `${l}:${hot(l)}`),
    reworking,
    incident,
    s.max_rework_rounds,
    off,
    o.agents.filter((a) => a.phase === 'review').length,
  ].join('|');

  const measure = () => {
    const el = root.current;
    if (!el) return;
    const base = el.getBoundingClientRect();
    const box = new Map<Lane, { l: number; r: number; b: number; mid: number; cx: number }>();
    for (const l of LANES) {
      const r = el.querySelector(`[data-lane="${l}"]`)?.getBoundingClientRect();
      if (!r) return;
      box.set(l, {
        l: r.left - base.left,
        r: r.right - base.left,
        b: r.bottom - base.top,
        mid: r.top - base.top + r.height / 2,
        cx: r.left - base.left + r.width / 2,
      });
    }
    const next: Edge[] = [];
    LANES.slice(1).forEach((to, i) => {
      const a = box.get(LANES[i]!)!;
      const b = box.get(to)!;
      next.push({
        id: to,
        d: `M${a.r} ${a.mid}H${b.l - 5}`,
        cls: `edge${hot(to) ? ' hot' : ''}`,
      });
    });
    const bottom = Math.max(...[...box.values()].map((b) => b.b));
    const loop = (from: Lane, to: Lane, y: number, id: string, cls: string, text: string) => {
      const a = box.get(from)!;
      const b = box.get(to)!;
      const r = 10;
      next.push({
        id,
        cls,
        d: `M${a.cx} ${a.b}V${y - r}q0 ${r} ${-r} ${r}H${b.cx + r}q${-r} 0 ${-r} ${-r}V${b.b + 6}`,
        label: { x: (a.cx + b.cx) / 2, y, text },
      });
    };
    const rounds = `sent back with findings, at most ${s.max_rework_rounds}×`;
    loop(
      'review',
      'implement',
      bottom + 16,
      'rework',
      `edge back${reworking ? ' hot' : ''}`,
      rounds,
    );
    if (incident && (s.post_merge_check || s.deploy_command || agent('merge_review')?.enabled))
      loop('release', 'backlog', bottom + 36, 'incident', 'edge back', 'incident becomes a ticket');
    setEdges(next);
  };
  useLayoutEffect(measure, [signature]);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !root.current) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(root.current);
    for (const n of root.current.querySelectorAll('[data-lane]')) ro.observe(n);
    return () => ro.disconnect();
  }, [signature]);

  const steps = new Map<string, StepState>();
  if (focus) {
    for (const g of gateProgress(focus.issue, o)) steps.set(g.step, g.state);
    for (const r of focus.issue.pipeline?.steps ?? []) steps.set(r.step, r.status);
    for (const l of liveFor(o, focus.issue.id)) steps.set(l.step, 'live');
  } else for (const l of o.live) steps.set(l.step, 'live');
  // Implementers are ordinary sessions, not pipeline steps.
  const building = (focus ? [focus] : at('implement')).filter((p) => p.issue.status === 'running');
  if (building.length > 0) steps.set('implementer', 'live');

  const agentRow = (a: PipelineAgentInfo) => (
    <Row
      key={a.id}
      name={a.name}
      title={a.description}
      state={a.enabled ? steps.get(a.id) : 'off'}
      count={
        a.id === 'implementer' ? building.length : o.live.filter((x) => x.step === a.id).length
      }
      onClick={() => {
        const l = o.live.find((x) => x.step === a.id && (!focus || x.issueId === focus.issue.id));
        const key = l?.key ?? (a.id === 'implementer' ? building[0]?.issue.id : undefined);
        if (key) props.onOpenAgent(key);
        else props.onConfigure(a.id);
      }}
      {...(a.optional
        ? {
            control: (
              <Switch
                on={a.enabled}
                label={a.name}
                test={`agent-switch-${a.id}`}
                onChange={(enabled) => props.onPatch({ agents: { [a.id]: { enabled } } })}
              />
            ),
          }
        : {})}
    />
  );
  const commandRow = (name: string, step: string, command: string | null, title: string) => (
    <Row
      name={name}
      title={command ?? title}
      state={command ? steps.get(step) : 'off'}
      count={o.live.filter((x) => x.step === step).length}
      onClick={() => props.onConfigure(null)}
      control={command ? undefined : <span class="row-hint">set up</span>}
    />
  );
  const lane = (id: Lane, name: string, children?: ComponentChildren, cls = '') => {
    const items = at(id);
    return (
      <div
        class={`stage ${cls}${hot(id) ? ' hot' : ''}${
          items.some((p) => p.at.state === 'you') ? ' you' : ''
        }`}
        data-lane={id}
        data-test={`stage-${id}`}
      >
        <div class="stage-head">
          <span>{name}</span>
          <b>{items.length || ''}</b>
        </div>
        {children}
        {id !== 'backlog' && id !== 'done' && <Chips items={items} {...props} />}
      </div>
    );
  };
  const planner = agent('planner');
  const auditor = agent('auditor');
  const review = o.agents.filter((a) => a.phase === 'review');

  return (
    <div class="pipe-scroll">
      <div
        class={`pipe-flow${off ? ' off' : ''}`}
        ref={root}
        style={`padding-bottom:${LOOP_SPACE}px`}
        role="group"
        aria-label="Ticket pipeline"
      >
        <svg class="pipe-edges" aria-hidden="true">
          <defs>
            <marker
              id="tip"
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
          {edges.map((e) => (
            <g key={e.id} class={e.cls}>
              <path d={e.d} marker-end="url(#tip)" />
              {e.label && (
                <text x={e.label.x} y={e.label.y} text-anchor="middle" dominant-baseline="middle">
                  {e.label.text}
                </text>
              )}
            </g>
          ))}
        </svg>
        {lane(
          'backlog',
          'Backlog',
          <>
            <p class="stage-note">You assign a ticket</p>
            {planner && steps.get('planner') === 'live' && agentRow(planner)}
          </>,
          'narrow',
        )}
        {lane(
          'implement',
          'Implement',
          <>{o.agents.filter((a) => a.phase === 'build').map(agentRow)}</>,
        )}
        {lane(
          'check',
          'Check',
          <>
            <Row
              name="Mergeable"
              title="The work is committed and merges cleanly"
              state={steps.get('check')}
              count={0}
            />
            <Row
              name={s.check_command ?? 'Tests'}
              mono={s.check_command !== null}
              title={s.check_command ?? 'A command that must succeed, such as your tests'}
              state={s.check_command ? steps.get('check') : 'off'}
              count={0}
              onClick={() => props.onConfigure(null)}
              control={s.check_command ? undefined : <span class="row-hint">set up</span>}
            />
          </>,
        )}
        {lane('review', 'Review', <>{review.map(agentRow)}</>)}
        {lane(
          'merge',
          'Merge',
          <Row
            name="Auto"
            title={
              s.auto_accept
                ? 'A ticket that passes is merged at once'
                : 'A ticket that passes waits for you to accept it'
            }
            state={s.auto_accept ? steps.get('merge') : 'off'}
            count={0}
            control={
              <Switch
                on={s.auto_accept}
                label="Merge automatically"
                test="auto-accept"
                onChange={(auto_accept) => props.onPatch({ auto_accept })}
              />
            }
          />,
          'narrow',
        )}
        {lane(
          'release',
          'After merge',
          <>
            <Row
              name="Check again"
              title="Runs the check command on the merged result"
              state={s.post_merge_check ? steps.get('post_check') : 'off'}
              count={0}
              control={
                <Switch
                  on={s.post_merge_check}
                  disabled={!s.check_command}
                  label="Check again after the merge"
                  onChange={(post_merge_check) => props.onPatch({ post_merge_check })}
                />
              }
            />
            {o.agents.filter((a) => a.id === 'merge_review').map(agentRow)}
            {commandRow('Deploy', 'deploy', s.deploy_command, 'No deploy command')}
            {s.deploy_command &&
              commandRow('Smoke test', 'smoke', s.smoke_command, 'No smoke test command')}
            {o.agents.filter((a) => a.phase === 'release' && a.id !== 'merge_review').map(agentRow)}
          </>,
        )}
        {lane(
          'done',
          'Done',
          auditor && steps.get('auditor') === 'live' && agentRow(auditor),
          'narrow',
        )}
      </div>
    </div>
  );
}

const MARK: Record<StepState | 'off' | 'idle', string> = {
  passed: '✓',
  failed: '✕',
  error: '!',
  skipped: '–',
  live: '',
  todo: '',
  idle: '',
  off: '',
};

function Row(props: {
  name: string;
  title: string;
  state: StepState | 'off' | undefined;
  /** Sessions of this agent at work, shown from two. */
  count: number;
  mono?: boolean;
  onClick?: () => void;
  control?: ComponentChildren;
}) {
  const state = props.state ?? 'idle';
  return (
    <div class={`row ${state}`} title={props.title}>
      <span class="row-mark">{MARK[state]}</span>
      {props.onClick ? (
        <button class={`row-name${props.mono ? ' mono' : ''}`} onClick={props.onClick}>
          {props.name}
        </button>
      ) : (
        <span class={`row-name${props.mono ? ' mono' : ''}`}>{props.name}</span>
      )}
      {props.count > 1 && <span class="row-count">{props.count}</span>}
      {props.control}
    </div>
  );
}

const MAX_CHIPS = 4;

function Chips(props: { items: Placed[] } & PipelineViewProps) {
  if (props.items.length === 0) return null;
  const order = { live: 0, you: 1, queued: 2, rest: 3 };
  const items = [...props.items].sort((a, b) => order[a.at.state] - order[b.at.state]);
  const rest = items.length - MAX_CHIPS;
  return (
    <div class="stage-chips">
      {items.slice(0, MAX_CHIPS).map(({ issue, at }) => (
        <button
          key={issue.id}
          class={`tchip ${at.state}${props.focusId === issue.id ? ' focus' : ''}`}
          title={`${issue.title}\n${at.note}`}
          data-test="pipe-ticket"
          onMouseEnter={() => props.onFocus(issue.id)}
          onMouseLeave={() => props.onFocus(null)}
          onFocus={() => props.onFocus(issue.id)}
          onBlur={() => props.onFocus(null)}
          onClick={() => {
            const live = liveFor(props.overview, issue.id)[0];
            if (props.sessions.has(issue.id)) props.onOpenAgent(issue.id);
            else if (live) props.onOpenAgent(live.key);
            else props.onOpenTicket(issue);
          }}
        >
          {issue.identifier}
        </button>
      ))}
      {rest > 0 && <span class="tchip more">+{rest}</span>}
    </div>
  );
}
