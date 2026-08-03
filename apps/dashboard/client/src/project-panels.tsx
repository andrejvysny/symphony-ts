import type { ActivityDTO, ProjectDTO } from './api.js';
import { LiveDot } from './util.js';

/** Sort for every project list in the UI: open (busiest first) → registered → unregistered. */
export function sortProjects(projects: ProjectDTO[], activity: ActivityDTO | null): ProjectDTO[] {
  const runningOf = (p: ProjectDTO) =>
    activity?.projects.find((a) => a.project_id === p.project_id)?.running ??
    p.counts?.running ??
    0;
  const tier = (p: ProjectDTO) => (p.open ? 0 : p.registered ? 1 : 2);
  return [...projects].sort((a, b) => {
    const t = tier(a) - tier(b);
    if (t !== 0) return t;
    if (a.open && b.open) {
      const r = runningOf(b) - runningOf(a);
      if (r !== 0) return r;
    }
    return a.name.localeCompare(b.name);
  });
}

/**
 * Shown when projects exist but none is selected (fresh tab, or the selection was cleared). A card
 * per project: "View" paints its board; "Open" boots a runtime for a project that isn't running.
 */
export function ProjectPicker(props: {
  projects: ProjectDTO[];
  activity: ActivityDTO | null;
  busyId: string | null;
  onSelect: (projectId: string) => void;
  onOpen: (projectId: string) => void;
  onNew: () => void;
}) {
  const rows = sortProjects(props.projects, props.activity);
  return (
    <div class="center picker-wrap" data-test="project-picker">
      <div class="picker">
        <div class="picker-head">
          <div class="picker-title">Pick a project</div>
          <div class="picker-sub">
            Every open project keeps running — choosing one only changes what this tab shows.
          </div>
        </div>
        <div class="picker-grid">
          {rows.map((p) => {
            const live = props.activity?.projects.find((a) => a.project_id === p.project_id);
            const running = live?.running ?? p.counts?.running ?? 0;
            const blocked = live?.blocked ?? p.counts?.blocked ?? 0;
            return (
              <div
                class={`picker-card${p.open ? ' open' : ''}`}
                key={p.project_id}
                data-test="picker-card"
                onClick={() => props.onSelect(p.project_id)}
              >
                <div class="pc-top">
                  <span class="pc-name">{p.name}</span>
                  <span class="mi-id">{p.identifier}</span>
                </div>
                <div class="pc-sub">{p.repo_path ?? p.repo ?? 'not registered'}</div>
                <div class="pc-counts">
                  {p.open ? (
                    <>
                      {running > 0 && <LiveDot />}
                      <span class={running > 0 ? 'ab-c run' : 'ab-c dim'}>●{running} running</span>
                      {blocked > 0 && <span class="ab-c warn">▲{blocked} blocked</span>}
                    </>
                  ) : (
                    <span class="ab-c dim">○ closed</span>
                  )}
                </div>
                <div class="pc-actions">
                  <button
                    class="btn ghost sm"
                    data-test="picker-view"
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onSelect(p.project_id);
                    }}
                  >
                    View
                  </button>
                  {p.registered && !p.open && (
                    <button
                      class="btn primary sm"
                      data-test="picker-open"
                      disabled={props.busyId === p.project_id}
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onOpen(p.project_id);
                      }}
                    >
                      {props.busyId === p.project_id ? 'Opening…' : 'Open'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div class="picker-foot">
          <button class="btn sm" data-test="picker-new" onClick={props.onNew}>
            + Add / import project
          </button>
        </div>
      </div>
    </div>
  );
}

/** The selected project is registered but has no runtime — offer to boot it or pick another. */
export function ProjectClosedPanel(props: {
  name: string;
  lastError: string | null;
  busy: boolean;
  onOpen: () => void;
  onPickAnother: () => void;
}) {
  return (
    <div class="center" data-test="project-closed">
      <div class="project-empty">
        <div class="pe-mark">
          <i />
        </div>
        <div class="pe-title">«{props.name}» is not running</div>
        <div class="pe-sub">
          Its agents are stopped and its board is unavailable until you open it again. Other
          projects keep running.
        </div>
        {props.lastError && <div class="err-banner">⚠ {props.lastError}</div>}
        <div class="pe-actions">
          <button
            class="btn primary sm"
            data-test="closed-open"
            disabled={props.busy}
            onClick={props.onOpen}
          >
            {props.busy ? 'Opening…' : 'Open project'}
          </button>
          <button class="btn sm" data-test="closed-pick" onClick={props.onPickAnother}>
            Pick another
          </button>
        </div>
      </div>
    </div>
  );
}
