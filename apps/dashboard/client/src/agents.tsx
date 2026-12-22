/** Agents tab: who is working, who is on the team, and how the pipeline is set up. */

import { useEffect, useRef, useState } from 'preact/hooks';
import type {
  BoardIssueDTO,
  PipelineAgentInfo,
  PipelineOverview,
  PipelinePatch,
  SessionInfo,
} from './api.js';
import { EFFORTS, MODELS, withCurrent, type Option } from './agent-options.js';
import { stepName } from './pipeline-model.js';
import { PipelineSettings } from './pipeline-settings.js';
import { Switch } from './switch.js';
import { dur, fmtCost, LiveDot, secondsSince } from './util.js';

const PHASES: Array<{ phase: PipelineAgentInfo['phase']; name: string; note: string }> = [
  { phase: 'build', name: 'Build', note: 'Work on the ticket itself.' },
  {
    phase: 'review',
    name: 'Review before the merge',
    note: 'Each one can send a ticket back. More reviewers find more, cost more and take longer.',
  },
  { phase: 'release', name: 'After the merge', note: 'Work on the merged result.' },
  {
    phase: 'factory',
    name: 'Factory runs',
    note: 'Turn a specification into tickets, and judge the whole at the end.',
  },
];

export function AgentsView(props: {
  sessions: SessionInfo[];
  issuesById: Map<string, BoardIssueDTO>;
  overview: PipelineOverview | null;
  /** Agent to show opened, or '' for the pipeline settings; set when coming from the diagram. */
  focus: string | null;
  now: number;
  onOpen: (key: string) => void;
  onPatch: (patch: PipelinePatch) => Promise<void>;
}) {
  const { overview: o } = props;
  const [open, setOpen] = useState<string | null>(props.focus);
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const settings = useRef<HTMLElement>(null);
  useEffect(() => {
    if (props.focus === '') settings.current?.scrollIntoView({ block: 'start' });
    else if (props.focus)
      document.getElementById(`agent-${props.focus}`)?.scrollIntoView({ block: 'center' });
  }, [props.focus]);

  const save = async (patch: PipelinePatch): Promise<boolean> => {
    setErr(null);
    try {
      await props.onPatch(patch);
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };

  return (
    <div class="team" data-test="agents">
      <div class="team-main">
        <section>
          <h2>Working now</h2>
          {props.sessions.length === 0 ? (
            <p class="hint">Nobody. Assign a ticket on the board and its agents appear here.</p>
          ) : (
            <div class="working">
              {props.sessions.map((s) => {
                const issue = props.issuesById.get(s.subject_issue_id ?? '');
                return (
                  <button
                    class="working-card"
                    key={s.issue_id}
                    data-test="agent"
                    onClick={() => props.onOpen(s.issue_id)}
                  >
                    <span class="top">
                      <LiveDot />
                      <b>{stepName(s.role, o?.agents ?? [])}</b>
                      <span class="card-id">{s.issue_identifier}</span>
                      <span class="fill" />
                      <span class="t">{dur(secondsSince(s.started_at, props.now))}</span>
                    </span>
                    {issue && <span class="ttl">{issue.title}</span>}
                    <span class="act">
                      {s.last_action ?? 'Starting…'}
                      {fmtCost(s.tokens.cost_usd) && <em>{fmtCost(s.tokens.cost_usd)}</em>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {err && (
          <div class="err-banner boxed" data-test="team-error">
            ⚠ {err}
          </div>
        )}
        {o &&
          PHASES.map((ph) => (
            <section key={ph.phase}>
              <h2>
                {ph.name} <small>{ph.note}</small>
              </h2>
              <ul class="roster">
                {o.agents
                  .filter((a) => a.phase === ph.phase)
                  .map((a) => (
                    <AgentRow
                      key={a.id}
                      agent={a}
                      open={open === a.id}
                      onToggleOpen={() => setOpen(open === a.id ? null : a.id)}
                      onSave={save}
                      rejections={o.metrics.rejections.find((r) => r.step === a.id)?.count ?? 0}
                    />
                  ))}
              </ul>
              {ph.phase === 'review' &&
                (adding ? (
                  <NewReviewer
                    taken={o.agents.map((a) => a.id)}
                    onCancel={() => setAdding(false)}
                    onSave={async (patch) => {
                      if (await save(patch)) setAdding(false);
                    }}
                  />
                ) : (
                  <button class="btn sm" data-test="add-reviewer" onClick={() => setAdding(true)}>
                    Add your own reviewer
                  </button>
                ))}
            </section>
          ))}
      </div>
      {o && (
        <aside class="team-side" ref={settings}>
          <Results overview={o} />
          <PipelineSettings overview={o} onSave={save} />
        </aside>
      )}
    </div>
  );
}

function Select(props: {
  label: string;
  value: string;
  options: Option[];
  test?: string;
  onChange: (v: string) => void;
}) {
  return (
    <label class="field">
      <span>{props.label}</span>
      <select
        value={props.value}
        {...(props.test ? { 'data-test': props.test } : {})}
        onChange={(e) => props.onChange((e.target as HTMLSelectElement).value)}
      >
        {withCurrent(props.options, props.value).map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function AgentRow(props: {
  agent: PipelineAgentInfo;
  open: boolean;
  rejections: number;
  onToggleOpen: () => void;
  onSave: (patch: PipelinePatch) => Promise<boolean>;
}) {
  const a = props.agent;
  const [model, setModel] = useState(a.model ?? '');
  const [effort, setEffort] = useState(a.effort ?? '');
  const [instructions, setInstructions] = useState(a.instructions ?? '');
  const [busy, setBusy] = useState(false);
  const dirty =
    model !== (a.model ?? '') ||
    effort !== (a.effort ?? '') ||
    instructions.trim() !== (a.instructions ?? '');
  // Tickets bring their own model and effort for the implementer, over the global agent settings.
  const own = a.id === 'implementer';

  const save = async () => {
    setBusy(true);
    await props.onSave({
      agents: {
        [a.id]: {
          model: model || null,
          effort: effort || null,
          instructions: instructions.trim() || null,
        },
      },
    });
    setBusy(false);
  };

  return (
    <li class={`agent${a.enabled ? '' : ' off'}${props.open ? ' open' : ''}`} id={`agent-${a.id}`}>
      <div class="agent-top">
        {a.optional ? (
          <Switch
            on={a.enabled}
            label={a.name}
            test={`roster-switch-${a.id}`}
            onChange={(enabled) => void props.onSave({ agents: { [a.id]: { enabled } } })}
          />
        ) : (
          <span class="always" title="Nothing works without it">
            always
          </span>
        )}
        <button class="agent-name" aria-expanded={props.open} onClick={props.onToggleOpen}>
          <b>{a.name}</b>
          <span>{a.custom ? (a.instructions ?? a.description) : a.description}</span>
        </button>
        {props.rejections > 0 && (
          <span class="tag2" title="How often it sent a ticket back">
            {props.rejections} sent back
          </span>
        )}
        {(a.model || a.effort || (a.instructions && !a.custom)) && (
          <span class="tag2" title="Has its own settings">
            tuned
          </span>
        )}
      </div>
      {props.open &&
        (own ? (
          <p class="hint">
            Its model and effort come from Settings, or from the ticket where it sets its own.
          </p>
        ) : (
          <div class="agent-edit">
            <div class="two">
              <Select label="Model" value={model} options={MODELS} onChange={setModel} />
              <Select label="Effort" value={effort} options={EFFORTS} onChange={setEffort} />
            </div>
            <label class="field">
              <span>{a.custom ? 'What it checks' : 'Extra instructions'}</span>
              <textarea
                rows={3}
                value={instructions}
                placeholder="For example: money is always an integer number of cents."
                onInput={(e) => setInstructions((e.target as HTMLTextAreaElement).value)}
              />
            </label>
            <div class="form-foot">
              {a.custom && (
                <button
                  class="btn ghost danger sm"
                  onClick={() => void props.onSave({ agents: { [a.id]: null } })}
                >
                  Remove
                </button>
              )}
              <span class="fill" />
              <button class="btn sm primary" disabled={busy || !dirty} onClick={() => void save()}>
                Save
              </button>
            </div>
          </div>
        ))}
    </li>
  );
}

/** A config key from a display name: letters, digits and underscores, starting with a letter. */
export function reviewerId(name: string, taken: readonly string[]): string {
  const base =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^[^a-z]+|_+$/g, '')
      .slice(0, 28) || 'reviewer';
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}_${n}`;
  return id;
}

function NewReviewer(props: {
  taken: readonly string[];
  onCancel: () => void;
  onSave: (patch: PipelinePatch) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [instructions, setInstructions] = useState('');
  const [runs, setRuns] = useState(false);
  return (
    <form
      class="agent-edit boxed"
      data-test="new-reviewer"
      onSubmit={(e) => {
        e.preventDefault();
        void props.onSave({
          agents: {
            [reviewerId(name, props.taken)]: {
              name: name.trim(),
              instructions: instructions.trim(),
              ...(runs ? { runs_code: true } : {}),
            },
          },
        });
      }}
    >
      <label class="field">
        <span>Name</span>
        <input
          autofocus
          maxLength={40}
          placeholder="Performance"
          value={name}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
      </label>
      <label class="field">
        <span>What it checks, and what should block a merge</span>
        <textarea
          rows={4}
          placeholder="Look for queries inside loops and unbounded lists. Block when a page would get slower with more data."
          value={instructions}
          onInput={(e) => setInstructions((e.target as HTMLTextAreaElement).value)}
        />
      </label>
      <label class="check">
        <input
          type="checkbox"
          checked={runs}
          onChange={(e) => setRuns((e.target as HTMLInputElement).checked)}
        />
        It has to run the software (slower: it works alone in the checkout)
      </label>
      <div class="form-foot">
        <span class="fill" />
        <button type="button" class="btn ghost sm" onClick={props.onCancel}>
          Cancel
        </button>
        <button class="btn sm primary" disabled={!name.trim() || !instructions.trim()}>
          Add reviewer
        </button>
      </div>
    </form>
  );
}

function Results(props: { overview: PipelineOverview }) {
  const { metrics: m, agents } = props.overview;
  const top = m.rejections.slice(0, 5);
  const max = top[0]?.count ?? 1;
  return (
    <section data-test="results">
      <h2>Results</h2>
      {m.merged === 0 && top.length === 0 ? (
        <p class="hint">Appears once tickets have gone through the pipeline.</p>
      ) : (
        <>
          <dl class="facts">
            <div>
              <dt>Merged</dt>
              <dd>{m.merged}</dd>
            </div>
            <div title="Merged without being sent back">
              <dt>First try</dt>
              <dd>{m.merged > 0 ? `${Math.round((m.firstPass / m.merged) * 100)}%` : '—'}</dd>
            </div>
            <div title="Implementation, reviews and rework together">
              <dt>Cost each</dt>
              <dd>{fmtCost(m.avgCostUsd) ?? '—'}</dd>
            </div>
          </dl>
          {top.length > 0 && (
            <>
              <h3>Who sends work back</h3>
              <ul class="tools">
                {top.map((r) => (
                  <li key={r.step}>
                    <span>{stepName(r.step, agents)}</span>
                    <i style={`width:${(r.count / max) * 100}%`} />
                    <b>{r.count}</b>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
