/** A ticket's way through the pipeline: every check and review of every attempt, with its report. */

import { useState } from 'preact/hooks';
import { useProjectApi } from './api-context.js';
import type {
  BoardIssueDTO,
  IssueDetailDTO,
  PipelineOverview,
  SessionInfo,
  StageRecord,
} from './api.js';
import { renderMd } from './markdown.js';
import { gateSteps, liveFor, stepName, type Position } from './pipeline-model.js';
import { dur, fmtCost, LiveDot } from './util.js';

const MARK = { passed: '✓', failed: '✕', error: '!', skipped: '–' } as const;
const VERDICT = {
  passed: 'passed',
  failed: 'sent back',
  error: 'could not finish',
  skipped: 'skipped',
} as const;

export function TicketProgress(props: {
  issue: BoardIssueDTO;
  detail: IssueDetailDTO | null;
  overview: PipelineOverview;
  at: Position | undefined;
  session: SessionInfo | undefined;
  onOpenAgent: (key: string) => void;
  onChanged: () => void;
}) {
  const { issue, overview: o } = props;
  const p = props.detail?.pipeline ?? null;
  const live = liveFor(o, issue.id);
  if (!p && !props.session && live.length === 0) return null;

  const round = p?.round ?? 1;
  const records = p?.records ?? [];
  const current = records.filter((r) => r.round === round);
  const done = new Set(current.map((r) => r.step));
  const liveSteps = new Set(live.map((l) => l.step));
  // What this attempt still has to pass; pointless once it was merged or handed over.
  const ahead = p?.mergedAt
    ? []
    : gateSteps(o).filter((step) => !done.has(step) && !liveSteps.has(step));
  const earlier = [...new Set(records.map((r) => r.round))].filter((r) => r !== round).reverse();

  return (
    <section class="progress" data-test="ticket-progress">
      <div class="progress-head">
        <h3>Progress</h3>
        <span class={`note ${props.at?.state ?? ''}`}>{props.at?.note}</span>
        <span class="fill" />
        {o.settings.preview && !p?.mergedAt && props.detail && (
          <Preview id={issue.id} url={props.detail.preview_url} onChanged={props.onChanged} />
        )}
      </div>
      <ol>
        <li class={props.session ? 'live' : 'passed'}>
          {props.session ? <LiveDot /> : <span class="mark">✓</span>}
          <span class="name">Implementation{round > 1 ? `, attempt ${round}` : ''}</span>
          {props.session && (
            <button class="link" onClick={() => props.onOpenAgent(issue.id)}>
              Watch
            </button>
          )}
        </li>
        {current.map((r, n) => (
          <Finished key={`${r.step}${n}`} record={r} overview={o} open={r.status === 'failed'} />
        ))}
        {live.map((l) => (
          <li key={l.key} class="live">
            <LiveDot />
            <span class="name">{stepName(l.step, o.agents)}</span>
            <button class="link" onClick={() => props.onOpenAgent(l.key)}>
              Watch
            </button>
          </li>
        ))}
        {ahead.map((step) => (
          <li key={step} class="todo">
            <span class="mark">○</span>
            <span class="name">{stepName(step, o.agents)}</span>
          </li>
        ))}
      </ol>
      {earlier.map((r) => (
        <details key={r}>
          <summary>Attempt {r}</summary>
          <ol>
            {records
              .filter((x) => x.round === r)
              .map((x, n) => (
                <Finished key={`${x.step}${n}`} record={x} overview={o} open={false} />
              ))}
          </ol>
        </details>
      ))}
    </section>
  );
}

function Finished(props: { record: StageRecord; overview: PipelineOverview; open: boolean }) {
  const r = props.record;
  const [open, setOpen] = useState(props.open);
  const sec = Math.round((Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000);
  const facts = [
    VERDICT[r.status],
    ...(sec > 0 ? [dur(sec)] : []),
    ...(fmtCost(r.costUsd) ? [fmtCost(r.costUsd)] : []),
  ].join(' · ');
  return (
    <li class={r.status}>
      <span class="mark">{MARK[r.status]}</span>
      <button class="name" aria-expanded={open} onClick={() => setOpen(!open)}>
        {stepName(r.step, props.overview.agents)}
      </button>
      <span class="facts2">{facts}</span>
      {open && <div class="report md">{renderMd(r.report)}</div>}
    </li>
  );
}

function Preview(props: { id: string; url: string | null; onChanged: () => void }) {
  const api = useProjectApi();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      props.onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (props.url)
    return (
      <span class="preview" data-test="preview">
        <a class="btn xs" href={props.url} target="_blank" rel="noopener noreferrer">
          Open preview ↗
        </a>
        <button
          class="btn xs ghost"
          disabled={busy}
          onClick={() => void run(() => api.stopPreview(props.id))}
        >
          Stop
        </button>
      </span>
    );
  return (
    <span class="preview" data-test="preview">
      {err && (
        <span class="note you" title={err}>
          {err.split('\n')[0]}
        </span>
      )}
      <button
        class="btn xs"
        disabled={busy}
        title="Run this ticket's version of the application"
        onClick={() =>
          void run(async () => {
            const r = await api.startPreview(props.id);
            if (!r.ok) throw new Error(r.error);
          })
        }
      >
        {busy ? 'Starting…' : 'Start preview'}
      </button>
    </span>
  );
}
