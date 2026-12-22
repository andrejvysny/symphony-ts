import { useEffect, useRef, useState } from 'preact/hooks';
import type { ActivityDTO, ProjectDTO } from './api.js';
import { LiveDot } from './util.js';

/**
 * Host-wide activity pill: `▶N ▲M` (running / blocked across EVERY open project), with a popover
 * listing each open project, its counters and the identifiers currently running. Clicking a row
 * selects that project — the badge is how the operator notices work happening off-screen.
 */
export function ActivityBadge(props: {
  activity: ActivityDTO | null;
  projects: ProjectDTO[];
  selectedId: string | null;
  onSelect: (projectId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const a = props.activity;
  const running = a?.global.running ?? 0;
  const blocked = a?.global.blocked ?? 0;
  const rows = a?.projects ?? [];
  const nameOf = (id: string) => props.projects.find((p) => p.project_id === id)?.name ?? id;

  return (
    <div class="actbadge" ref={ref}>
      <button
        class={`actbadge-pill${running > 0 ? ' hot' : ''}`}
        data-test="activity-badge"
        title={`${running} agent${running === 1 ? '' : 's'} running · ${blocked} blocked · ${
          a?.global.open_projects ?? 0
        } open project(s)`}
        onClick={() => setOpen((o) => !o)}
      >
        {running > 0 ? <LiveDot /> : <span class="ab-idle" />}
        <span class="ab-n" data-test="activity-running">
          ▶{running}
        </span>
        {a && a.global.max_concurrent_agents > 0 && (
          <span class="ab-cap">of {a.global.max_concurrent_agents}</span>
        )}
        <span class={`ab-n${blocked > 0 ? ' warn' : ' dim'}`} data-test="activity-blocked">
          ▲{blocked}
        </span>
      </button>
      {open && (
        <div class="menu actbadge-menu" data-test="activity-menu">
          <div class="menu-head">Across all projects</div>
          {rows.length === 0 && <div class="menu-empty">no open projects</div>}
          {rows.map((p) => (
            <button
              class={`menu-item ab-row${p.project_id === props.selectedId ? ' on' : ''}`}
              key={p.project_id}
              data-test="activity-row"
              onClick={() => {
                setOpen(false);
                props.onSelect(p.project_id);
              }}
            >
              <span class="mi-check">{p.project_id === props.selectedId ? '✓' : ''}</span>
              <span class="mi-body">
                <span class="mi-name">{nameOf(p.project_id)}</span>
                <span class="ab-counts">
                  <span class={p.running > 0 ? 'ab-c run' : 'ab-c dim'}>●{p.running} running</span>
                  {p.blocked > 0 && <span class="ab-c warn">▲{p.blocked} blocked</span>}
                  {p.plan_running + p.order_running > 0 && (
                    <span class="ab-c dim">✎{p.plan_running + p.order_running} planning</span>
                  )}
                  {p.status !== 'running' && p.status !== null && (
                    <span class="ab-c dim">{p.status}</span>
                  )}
                </span>
                {p.running_issues.length > 0 && (
                  <span class="ab-issues">
                    {p.running_issues.map((r) => (
                      <span class="chip dim" key={r.issue_id}>
                        {r.identifier}
                      </span>
                    ))}
                  </span>
                )}
              </span>
            </button>
          ))}
          {a && (
            <div class="ab-foot">
              {a.global.slots_free} of {a.global.max_concurrent_agents || '—'} slots free
            </div>
          )}
        </div>
      )}
    </div>
  );
}
