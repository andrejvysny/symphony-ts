import { useEffect, useRef, useState } from 'preact/hooks';
import { hostApi, type ActivityDTO, type ProjectDTO } from './api.js';
import { sortProjects } from './project-panels.js';
import { LiveDot } from './util.js';

/** Live counters for one row, preferring the pushed activity snapshot over the list DTO. */
function countsFor(p: ProjectDTO, activity: ActivityDTO | null) {
  const live = activity?.projects.find((a) => a.project_id === p.project_id);
  return {
    running: live?.running ?? p.counts?.running ?? 0,
    blocked: live?.blocked ?? p.counts?.blocked ?? 0,
    devRunning: live?.dev_server_running ?? p.dev_server_running,
  };
}

/**
 * Header dropdown. Selecting a row is a pure VIEW switch — every open project keeps running — so the
 * row itself is always clickable; the trailing controls are what actually start/stop a runtime.
 */
export function ProjectSwitcher(props: {
  projects: ProjectDTO[];
  activity: ActivityDTO | null;
  selectedId: string | null;
  busyId: string | null;
  onSelect: (projectId: string) => void;
  onOpen: (projectId: string) => void;
  onClose: (projectId: string) => void;
  onNew: () => void;
  onManage: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const selected = props.projects.find((p) => p.project_id === props.selectedId);
  const rows = sortProjects(props.projects, props.activity);

  const stop = (p: ProjectDTO, running: number) => {
    if (running > 0 && confirmStop !== p.project_id) {
      setConfirmStop(p.project_id);
      return;
    }
    setConfirmStop(null);
    props.onClose(p.project_id);
  };

  return (
    <div class="proj" ref={ref}>
      <button
        class="proj-btn"
        data-test="project-switcher"
        onClick={() => {
          setConfirmStop(null);
          setOpen((o) => !o);
        }}
      >
        <span class="proj-ico">▦</span>
        <span class="proj-name">{selected?.name ?? 'Pick a project'}</span>
        <span class="proj-caret">▾</span>
      </button>
      {open && (
        <div class="menu proj-menu" data-test="project-menu">
          <div class="menu-head">Projects</div>
          {rows.length === 0 && <div class="menu-empty">no projects found</div>}
          {rows.map((p) => {
            const { running, blocked, devRunning } = countsFor(p, props.activity);
            const busy = props.busyId === p.project_id;
            const isSelected = p.project_id === props.selectedId;
            return (
              <div class="menu-row" key={p.project_id}>
                <button
                  class={`menu-item${isSelected ? ' on' : ''}`}
                  data-test="project-item"
                  title={p.registered ? (p.repo ?? '') : 'on disk, not registered'}
                  onClick={() => {
                    setOpen(false);
                    props.onSelect(p.project_id);
                  }}
                >
                  <span class="mi-check">{isSelected ? '✓' : ''}</span>
                  <span class="mi-body">
                    <span class="mi-name">
                      {p.name}
                      {p.identifier ? <span class="mi-id"> {p.identifier}</span> : null}
                    </span>
                    <span class="mi-dots" data-test="project-dots">
                      {p.open ? (
                        <>
                          {running > 0 && <LiveDot />}
                          <span class={running > 0 ? 'ab-c run' : 'ab-c dim'}>
                            ●{running} running
                          </span>
                          {blocked > 0 && <span class="ab-c warn">▲{blocked} blocked</span>}
                          {devRunning && (
                            <span class="ab-c dev" title="dev server running">
                              ⧉ dev
                            </span>
                          )}
                        </>
                      ) : (
                        <span class="ab-c dim">○ closed</span>
                      )}
                    </span>
                  </span>
                </button>
                <div class="mi-ctl">
                  {p.registered && !p.open && (
                    <button
                      class="btn ghost sm"
                      data-test="project-open"
                      disabled={busy}
                      title="Start this project's runtime — its agents begin polling"
                      onClick={() => props.onOpen(p.project_id)}
                    >
                      {busy ? '…' : 'Open'}
                    </button>
                  )}
                  {p.open &&
                    (confirmStop === p.project_id ? (
                      <span class="pm-confirm" data-test="project-stop-confirm">
                        <span class="mi-warn">
                          Stop {running} running agent{running === 1 ? '' : 's'} in «{p.name}»?
                        </span>
                        <button
                          class="btn danger sm"
                          disabled={busy}
                          onClick={() => stop(p, running)}
                        >
                          Stop
                        </button>
                        <button class="btn ghost sm" onClick={() => setConfirmStop(null)}>
                          Keep
                        </button>
                      </span>
                    ) : (
                      <button
                        class="btn ghost sm"
                        data-test="project-stop"
                        disabled={busy}
                        title="Stop this project's agents and drop its runtime (graceful)"
                        onClick={() => stop(p, running)}
                      >
                        {busy ? '…' : 'Stop'}
                      </button>
                    ))}
                  {p.repo_path && (
                    <a
                      class="mi-open"
                      data-test="project-editor"
                      title={`Open ${p.repo_path} in VS Code`}
                      href={`vscode://file${p.repo_path}`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      ↗
                    </a>
                  )}
                </div>
              </div>
            );
          })}
          <div class="menu-sep" />
          <button
            class="menu-item add"
            data-test="project-new"
            onClick={() => {
              setOpen(false);
              props.onNew();
            }}
          >
            <span class="mi-check">+</span>
            <span class="mi-body">
              <span class="mi-name">Add / import project</span>
              <span class="mi-sub">point at a folder — created + git-initialized if needed</span>
            </span>
          </button>
          <button
            class="menu-item manage"
            data-test="project-manage"
            onClick={() => {
              setOpen(false);
              props.onManage();
            }}
          >
            <span class="mi-check">⚙</span>
            <span class="mi-body">
              <span class="mi-name">Manage projects</span>
              <span class="mi-sub">rename · re-point · open / close · remove</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

/** Slugify a project name into an issue identifier prefix (uppercase, alnum, ≤8 chars). */
function deriveIdentifier(name: string): string {
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

export function CreateProjectModal(props: {
  onClose: () => void;
  onCreated: (project: ProjectDTO) => void;
}) {
  const [name, setName] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [idEdited, setIdEdited] = useState(false);
  const [repo, setRepo] = useState('');
  const [configDir, setConfigDir] = useState('');
  const [devStart, setDevStart] = useState('');
  const [devUrl, setDevUrl] = useState('');
  const [openAfter, setOpenAfter] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const onName = (v: string) => {
    setName(v);
    if (!idEdited) setIdentifier(deriveIdentifier(v));
  };

  const submit = async () => {
    if (!name.trim() || !identifier.trim() || !repo.trim()) {
      setErr('Name, identifier and repo are all required');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const created = await hostApi.createProject({
        name: name.trim(),
        identifier: identifier.trim(),
        repo: repo.trim(),
        ...(configDir.trim() ? { config_dir: configDir.trim() } : {}),
        ...(devStart.trim()
          ? {
              dev_server: {
                start: devStart.trim(),
                ...(devUrl.trim() ? { url: devUrl.trim() } : {}),
              },
            }
          : {}),
        ...(openAfter ? { open: true } : {}),
      });
      props.onCreated(created);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div class="overlay" onClick={props.onClose}>
      <div class="modal" data-test="create-project-modal" onClick={(e) => e.stopPropagation()}>
        <h3>Add / import project</h3>
        {err && (
          <div class="err-banner" style="border-radius:7px;margin-bottom:8px">
            {err}
          </div>
        )}
        <label class="field">
          <span>Name</span>
          <input
            data-test="project-name"
            value={name}
            onInput={(e) => onName((e.target as HTMLInputElement).value)}
          />
        </label>
        <label class="field">
          <span>Identifier (issue id prefix)</span>
          <input
            data-test="project-identifier"
            value={identifier}
            onInput={(e) => {
              setIdEdited(true);
              setIdentifier((e.target as HTMLInputElement).value.toUpperCase());
            }}
          />
        </label>
        <label class="field">
          <span>Project folder</span>
          <input
            data-test="project-repo"
            placeholder="~/code/my-project"
            value={repo}
            onInput={(e) => setRepo((e.target as HTMLInputElement).value)}
          />
          <span class="field-hint">
            An existing folder is imported as-is; a missing one is created and git-initialized when
            the project first opens.
          </span>
        </label>
        <label class="field">
          <span>Claude config dir (optional)</span>
          <input
            data-test="project-config-dir"
            placeholder="~/.claude-personal"
            value={configDir}
            onInput={(e) => setConfigDir((e.target as HTMLInputElement).value)}
          />
          <span class="field-hint">
            Sets CLAUDE_CONFIG_DIR for this project's agent runs — pick which local Claude
            login/subscription it uses. Leave blank to use the default account.
          </span>
        </label>
        <label class="field">
          <span>Dev server start command (optional)</span>
          <input
            data-test="project-dev-start"
            placeholder="npm run dev"
            value={devStart}
            onInput={(e) => setDevStart((e.target as HTMLInputElement).value)}
          />
          <span class="field-hint">
            A local dev server the dashboard can Start/Stop from the top bar. Leave blank to skip
            (configurable later via Manage projects).
          </span>
        </label>
        {devStart.trim() && (
          <label class="field">
            <span>Dev server URL (optional)</span>
            <input
              data-test="project-dev-url"
              placeholder="http://localhost:5173"
              value={devUrl}
              onInput={(e) => setDevUrl((e.target as HTMLInputElement).value)}
            />
            <span class="field-hint">
              Backs the "Open ↗" button once the dev server is running.
            </span>
          </label>
        )}
        <label class="field check">
          <input
            type="checkbox"
            data-test="project-open-after"
            checked={openAfter}
            onChange={(e) => setOpenAfter((e.target as HTMLInputElement).checked)}
          />
          <span>Open after creating (start its agents right away)</span>
        </label>
        <div class="modal-actions">
          <button class="btn ghost sm" onClick={props.onClose}>
            Cancel
          </button>
          <button
            class="btn primary sm"
            data-test="project-create-submit"
            disabled={busy}
            onClick={submit}
          >
            {busy ? 'Creating…' : 'Create project'}
          </button>
        </div>
      </div>
    </div>
  );
}
