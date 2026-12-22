/** Factory tab: hand over a specification, approve the plan, watch it become verified code. */

import { useCallback, useEffect, useState } from 'preact/hooks';
import { useAgentLog } from './agent-log.js';
import { useProjectApi } from './api-context.js';
import type { FactoryAction, FactoryDetailDTO, FactoryRunDTO, PipelineOverview } from './api.js';
import { stepName } from './pipeline-model.js';
import { LiveDot } from './util.js';

const ACTIVE: ReadonlyArray<FactoryRunDTO['status']> = [
  'planning',
  'awaiting_approval',
  'materializing',
  'running',
  'auditing',
];

export function FactoryView(props: {
  overview: PipelineOverview | null;
  onOpenAgent: (key: string) => void;
  onOpenTicket: (issueId: string) => void;
  onChanged: () => void;
}) {
  const api = useProjectApi();
  const [runs, setRuns] = useState<FactoryRunDTO[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [detail, setDetail] = useState<FactoryDetailDTO | null>(null);
  const [composing, setComposing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const runId = picked ?? runs?.[0]?.runId ?? null;
  const load = useCallback(async () => {
    const list = await api.listFactories();
    setRuns(list);
    const id = picked ?? list[0]?.runId;
    setDetail(id ? await api.getFactory(id) : null);
  }, [api, picked]);

  useEffect(() => {
    let stop = false;
    const tick = () =>
      load().catch((e: Error) => {
        if (!stop) setErr(e.message);
      });
    void tick();
    const id = setInterval(() => void tick(), 2_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [load]);

  const act = async (fn: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await fn();
      if (!r.ok) setErr(r.error);
      await load();
      props.onChanged();
      return r.ok;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const active = runs?.some((r) => ACTIVE.includes(r.status)) ?? false;
  const compose = runs !== null && !active && (composing || runs.length === 0);
  const run = detail?.run;

  return (
    <div class="sequence" data-test="factory">
      <div class="seq-head">
        <div class="seq-title">
          <b>Factory</b>
          <span class="seq-sub">
            Hand over a specification. Agents plan it, build it, and independently verify it.
          </span>
        </div>
        <div class="seq-headright">
          {(runs?.length ?? 0) > 1 && !compose && (
            <select
              class="field sm"
              aria-label="Factory run"
              value={runId ?? ''}
              onChange={(e) => setPicked((e.target as HTMLSelectElement).value)}
            >
              {runs!.map((r) => (
                <option key={r.runId} value={r.runId}>
                  {r.specName} · {new Date(r.createdAt).toLocaleString()}
                </option>
              ))}
            </select>
          )}
          {!active && !compose && runs !== null && (
            <button class="btn sm" data-test="factory-new" onClick={() => setComposing(true)}>
              New run
            </button>
          )}
        </div>
      </div>

      {err && <div class="err-banner">⚠ {err}</div>}

      {compose && (
        <SpecForm
          busy={busy}
          onCancel={runs.length > 0 ? () => setComposing(false) : null}
          onStart={async (input) => {
            if (await act(() => api.startFactory(input))) {
              setComposing(false);
              setPicked(null);
            }
          }}
        />
      )}
      {!compose && detail && run && (
        <RunView
          detail={detail}
          busy={busy}
          onAction={(action) => void act(() => api.factoryAction(run.runId, action))}
          overview={props.overview}
          onOpenAgent={props.onOpenAgent}
          onOpenTicket={props.onOpenTicket}
        />
      )}
    </div>
  );
}

function SpecForm(props: {
  busy: boolean;
  onStart: (i: { spec: string; spec_name: string; auto_approve: boolean }) => Promise<void>;
  onCancel: (() => void) | null;
}) {
  const [spec, setSpec] = useState('');
  const [name, setName] = useState('specification');
  const [auto, setAuto] = useState(false);
  return (
    <div class="seq-picker">
      <label class="fac-file">
        Specification file
        <input
          type="file"
          accept=".md,.markdown,.txt,text/*"
          onChange={(e) => {
            const file = (e.target as HTMLInputElement).files?.[0];
            if (!file) return;
            setName(file.name);
            void file.text().then(setSpec);
          }}
        />
      </label>
      <textarea
        class="seq-instr fac-spec"
        data-test="factory-spec"
        aria-label="Specification"
        placeholder="…or paste it here"
        value={spec}
        onInput={(e) => setSpec((e.target as HTMLTextAreaElement).value)}
      />
      <div class="seq-foot">
        <label class="fac-check">
          <input
            type="checkbox"
            checked={auto}
            onChange={(e) => setAuto((e.target as HTMLInputElement).checked)}
          />
          Start building without my approval of the plan
        </label>
        <div class="seq-foot-right">
          {props.onCancel && (
            <button class="btn ghost" onClick={props.onCancel}>
              Cancel
            </button>
          )}
          <button
            class="btn primary"
            data-test="factory-start"
            disabled={props.busy || spec.trim() === ''}
            onClick={() => void props.onStart({ spec, spec_name: name, auto_approve: auto })}
          >
            Plan it
          </button>
        </div>
      </div>
    </div>
  );
}

function RunView(props: {
  detail: FactoryDetailDTO;
  busy: boolean;
  onAction: (action: FactoryAction) => void;
  overview: PipelineOverview | null;
  onOpenAgent: (key: string) => void;
  onOpenTicket: (issueId: string) => void;
}) {
  const { run, tickets, stages, costUsd } = props.detail;
  const active = ACTIVE.includes(run.status);
  const resumable = run.paused || run.status === 'failed' || run.status === 'needs_attention';
  const button = (action: FactoryAction, label: string, cls = 'btn sm') => (
    <button
      class={cls}
      data-test={`factory-${action}`}
      disabled={props.busy}
      onClick={() => props.onAction(action)}
    >
      {label}
    </button>
  );
  const lastAudit = run.audits.at(-1);

  return (
    <div class="seq-picker">
      <div class="fac-bar">
        <b>{run.specName}</b>
        <span class={`plan-badge fac-${run.paused ? 'paused' : run.status}`}>
          {run.paused ? 'paused' : run.status.replaceAll('_', ' ')}
        </span>
        {costUsd > 0 && <span class="seq-count">${costUsd.toFixed(2)}</span>}
        <span class="fac-gap" />
        {run.status === 'awaiting_approval' && button('approve', 'Approve plan', 'btn sm primary')}
        {resumable && button('resume', 'Resume')}
        {active && !run.paused && run.status !== 'awaiting_approval' && button('pause', 'Pause')}
        {run.status !== 'completed' && run.status !== 'cancelled' && button('cancel', 'Discard')}
      </div>
      {run.paused && <div class="info-banner fac-note">Paused: {run.paused.reason}</div>}
      {run.error && <div class="err-banner fac-note">⚠ {run.error}</div>}
      {run.attention && <div class="err-banner fac-note">⚠ {run.attention}</div>}
      {run.deliveredBranch && (
        <div class="info-banner fac-note">
          Delivered to branch <code>{run.deliveredBranch}</code> in your repository.
        </div>
      )}

      <RunSteps detail={props.detail} />

      {stages.length > 0 && (
        <div class="working">
          {stages.map((s) => (
            <StageCard
              key={s.key}
              stage={s.key}
              name={stepName(s.step, props.overview?.agents ?? [])}
              subject={s.issueId ? s.identifier : run.specName}
              onOpen={() => props.onOpenAgent(s.key)}
            />
          ))}
        </div>
      )}

      {tickets.length > 0 && (
        <ul class="seq-list" data-test="factory-tickets">
          {tickets.map((t) => (
            <li key={t.id}>
              <button class="seq-pick fac-ticket" onClick={() => props.onOpenTicket(t.id)}>
                <span class="seq-id">{t.identifier}</span>
                <span class="seq-ttl">{t.title}</span>
                <span class="fac-gap" />
                {t.reworkRounds > 0 && <span class="seq-count">{t.reworkRounds}× reworked</span>}
                <span
                  class={`pill ${t.held ? 'blocked' : t.verified ? 'running' : 'paused'}`}
                  title={t.held ?? undefined}
                >
                  {t.held ? 'held' : t.verified ? 'verified' : t.state}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {run.plan && tickets.length === 0 && (
        <div class="seq-panel" data-test="factory-plan">
          <div class="seq-panel-h">Plan</div>
          <div class="seq-summary">{run.plan.summary}</div>
          {run.plan.assumptions.length > 0 && (
            <>
              <div class="seq-panel-h">Assumptions to check</div>
              <ul class="fac-list">
                {run.plan.assumptions.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
            </>
          )}
          {run.plan.outOfScope.length > 0 && (
            <>
              <div class="seq-panel-h">Not planned</div>
              <ul class="fac-list">
                {run.plan.outOfScope.map((o) => (
                  <li key={o.requirementId}>
                    {run.plan!.requirements.find((r) => r.id === o.requirementId)?.text} —{' '}
                    {o.reason}
                  </li>
                ))}
              </ul>
            </>
          )}
          <div class="seq-panel-h">{run.plan.tickets.length} tickets</div>
          <ol class="fac-list">
            {run.plan.tickets.map((t) => (
              <li key={t.key}>
                <b>{t.title}</b>
                {t.blockedBy.length > 0 && (
                  <span class="seq-count"> after {t.blockedBy.join(', ')}</span>
                )}
                <ul>
                  {t.acceptance.map((a) => (
                    <li key={a}>{a}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        </div>
      )}

      {run.plan && lastAudit && (
        <div class="seq-panel" data-test="factory-audit">
          <div class="seq-panel-h">Audit {lastAudit.round} against the specification</div>
          <div class="seq-summary">{lastAudit.summary}</div>
          <ul class="fac-list">
            {lastAudit.gatePassed === false && <li>❌ The verification command fails</li>}
            {lastAudit.requirements.map((r) => (
              <li key={r.requirementId} title={r.evidence}>
                {r.status === 'met' ? '✅' : r.status === 'partial' ? '🟡' : '❌'}{' '}
                {run.plan!.requirements.find((q) => q.id === r.requirementId)?.text}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const RUN_STEPS: Array<{ name: string; at: ReadonlyArray<FactoryRunDTO['status']> }> = [
  { name: 'Plan', at: ['planning'] },
  { name: 'Your approval', at: ['awaiting_approval'] },
  { name: 'Build', at: ['materializing', 'running'] },
  { name: 'Audit', at: ['auditing'] },
  { name: 'Delivered', at: ['completed'] },
];

/** Where the run stands between the specification and the delivered code. */
function RunSteps(props: { detail: FactoryDetailDTO }) {
  const { run, tickets } = props.detail;
  // A run that stopped shows how far it came: audited, built, or only planned.
  const at = RUN_STEPS.findIndex((s) => s.at.includes(run.status));
  const reached =
    at >= 0 ? at : run.audits.length > 0 ? 3 : tickets.length > 0 ? 2 : run.plan ? 1 : 0;
  const verified = tickets.filter((t) => t.verified).length;
  return (
    <ol class="run-steps" data-test="run-steps">
      {RUN_STEPS.map((s, n) => {
        const done = n < reached || run.status === 'completed';
        const now = n === at && !done;
        return (
          <li key={s.name} class={done ? 'done' : now ? 'now' : ''} aria-current={now || undefined}>
            <span class="mark">{done ? '✓' : now && !run.paused ? <LiveDot /> : n + 1}</span>
            <span>
              {s.name}
              {s.name === 'Build' && tickets.length > 0 && (
                <small>
                  {verified} of {tickets.length} verified
                </small>
              )}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** One of the run's agents at work, with the last thing it said or did. */
function StageCard(props: { stage: string; name: string; subject: string; onOpen: () => void }) {
  const log = useAgentLog(props.stage);
  const last = log.lines.at(-1);
  return (
    <button class="working-card" onClick={props.onOpen}>
      <span class="top">
        <LiveDot />
        <b>{props.name}</b>
        <span class="card-id">{props.subject}</span>
      </span>
      <span class="act">
        {last ? `${last.text.trim().slice(-160)} ${last.detail ?? ''}` : 'Starting…'}
      </span>
    </button>
  );
}
