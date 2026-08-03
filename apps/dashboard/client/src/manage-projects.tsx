import { useEffect, useState } from 'preact/hooks';
import { hostApi, type ActivityDTO, type ProjectDTO } from './api.js';
import { sortProjects } from './project-panels.js';

/**
 * List + manage projects: select (view), open / close (run or stop its agents), rename, re-point,
 * set the Claude account, configure the dev server, and remove from the registry.
 *
 * "Remove" is refused while a project is OPEN — the registry row is what its runtime was built from.
 */
export function ManageProjectsModal(props: {
  projects: ProjectDTO[];
  activity: ActivityDTO | null;
  selectedId: string | null;
  busyId: string | null;
  onClose: () => void;
  onChanged: () => void;
  onSelect: (projectId: string) => void;
  onOpen: (projectId: string) => void;
  onCloseProject: (projectId: string) => void;
  onAdd: () => void;
  /** When set, open straight into this project's dev-server editor (from the header CTA). */
  initialDevEditId?: string;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [edit, setEdit] = useState<{
    id: string;
    field: 'name' | 'repo' | 'config_dir';
    value: string;
  } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const [devEdit, setDevEdit] = useState<{
    id: string;
    start: string;
    stop: string;
    url: string;
  } | null>(null);

  // Header CTA path: open directly into the target project's dev-server editor (once, on mount).
  useEffect(() => {
    const id = props.initialDevEditId;
    if (!id) return;
    const p = props.projects.find((x) => x.project_id === id);
    if (p)
      setDevEdit({
        id: p.project_id,
        start: p.dev_server?.start ?? '',
        stop: p.dev_server?.stop ?? '',
        url: p.dev_server?.url ?? '',
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    setErr(null);
    try {
      await fn();
      props.onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveEdit = async () => {
    if (!edit) return;
    const value = edit.value.trim();
    const { id, field } = edit;
    setEdit(null);
    // config_dir accepts an empty value (clears the per-project account → inherit global default).
    if (!value && field !== 'config_dir') return;
    const patch =
      field === 'repo'
        ? { repo: value }
        : field === 'config_dir'
          ? { config_dir: value }
          : { name: value };
    await run(id, () => hostApi.updateProject(id, patch));
  };

  const saveDevEdit = async () => {
    if (!devEdit) return;
    const { id, start, stop, url } = devEdit;
    setDevEdit(null);
    // Empty `start` clears the dev-server config; otherwise persist the trimmed fields.
    const dev = start.trim()
      ? { start: start.trim(), stop: stop.trim() || undefined, url: url.trim() || undefined }
      : null;
    await run(id, () => hostApi.updateProject(id, { dev_server: dev }));
  };

  const rows = sortProjects(props.projects, props.activity);
  const runningOf = (p: ProjectDTO) =>
    props.activity?.projects.find((a) => a.project_id === p.project_id)?.running ??
    p.counts?.running ??
    0;

  return (
    <div class="overlay" onClick={props.onClose}>
      <div
        class="modal pm-modal"
        data-test="manage-projects-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="modal-head">
          <h3>Projects</h3>
          <button class="iconbtn" data-test="pm-close" title="Close" onClick={props.onClose}>
            ×
          </button>
        </div>
        {err && (
          <div class="err-banner" style="border-radius:7px;margin-bottom:8px">
            {err}
          </div>
        )}
        <div class="pm-list" data-test="pm-list">
          {rows.length === 0 && <div class="menu-empty">no projects found</div>}
          {rows.map((p) => {
            const ed = edit && edit.id === p.project_id ? edit : null;
            const rowBusy = busy === p.project_id || props.busyId === p.project_id;
            const running = runningOf(p);
            return (
              <div
                class={`pm-row${p.project_id === props.selectedId ? ' active' : ''}`}
                key={p.project_id}
                data-test="pm-row"
              >
                <div class="pm-main">
                  <div class="pm-name">
                    <span class="pm-title">{p.name}</span>
                    {p.identifier && <span class="mi-id">{p.identifier}</span>}
                    {p.open && (
                      <span class="pm-badge on" data-test="pm-open-badge">
                        open{running > 0 ? ` · ${running} running` : ''}
                      </span>
                    )}
                    {p.project_id === props.selectedId && (
                      <span class="pm-badge muted">viewing</span>
                    )}
                    {!p.registered && <span class="pm-badge muted">not registered</span>}
                  </div>
                  {ed ? (
                    <div class="pm-edit">
                      <input
                        autofocus
                        data-test="pm-edit-input"
                        value={ed.value}
                        placeholder={
                          ed.field === 'repo'
                            ? '~/code/my-project'
                            : ed.field === 'config_dir'
                              ? '~/.claude-personal (blank = default account)'
                              : 'Project name'
                        }
                        onInput={(e) =>
                          setEdit({ ...ed, value: (e.target as HTMLInputElement).value })
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void saveEdit();
                          }
                          if (e.key === 'Escape') setEdit(null);
                        }}
                      />
                      <button
                        class="btn primary sm"
                        disabled={rowBusy}
                        onClick={() => void saveEdit()}
                      >
                        Save
                      </button>
                      <button class="btn ghost sm" onClick={() => setEdit(null)}>
                        Cancel
                      </button>
                      {ed.field === 'repo' && p.open && (
                        <span class="pm-warn">re-points the live workspace — restarts agents</span>
                      )}
                    </div>
                  ) : devEdit && devEdit.id === p.project_id ? (
                    <div class="pm-edit pm-dev-edit" data-test="pm-dev-edit">
                      <input
                        autofocus
                        data-test="pm-dev-start"
                        value={devEdit.start}
                        placeholder="Start command, e.g. npm run dev (blank = remove)"
                        onInput={(e) =>
                          setDevEdit({ ...devEdit, start: (e.target as HTMLInputElement).value })
                        }
                      />
                      <input
                        data-test="pm-dev-stop"
                        value={devEdit.stop}
                        placeholder="Stop command (optional; blank = kill process)"
                        onInput={(e) =>
                          setDevEdit({ ...devEdit, stop: (e.target as HTMLInputElement).value })
                        }
                      />
                      <input
                        data-test="pm-dev-url"
                        value={devEdit.url}
                        placeholder="URL (optional), e.g. http://localhost:5173"
                        onInput={(e) =>
                          setDevEdit({ ...devEdit, url: (e.target as HTMLInputElement).value })
                        }
                      />
                      <div class="pm-dev-actions">
                        <button
                          class="btn primary sm"
                          disabled={rowBusy}
                          onClick={() => void saveDevEdit()}
                        >
                          Save
                        </button>
                        <button class="btn ghost sm" onClick={() => setDevEdit(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div class="pm-sub">
                        {p.repo_path ?? p.repo ?? (p.registered ? '—' : 'on disk, unregistered')}
                      </div>
                      {p.last_error && (
                        <div class="pm-sub pm-warn" data-test="pm-error">
                          {p.last_error}
                        </div>
                      )}
                      {p.config_dir && (
                        <div class="pm-sub" data-test="pm-account" title="CLAUDE_CONFIG_DIR">
                          account: {p.config_dir}
                        </div>
                      )}
                      {p.dev_server && (
                        <div class="pm-sub" data-test="pm-dev" title="Dashboard Start/Stop command">
                          dev: {p.dev_server.start}
                          {p.dev_server.url ? ` → ${p.dev_server.url}` : ''}
                        </div>
                      )}
                    </>
                  )}
                </div>
                {!ed && (
                  <div class="pm-actions">
                    {p.repo_path && (
                      <a
                        class="iconbtn"
                        data-test="pm-open-editor"
                        title={`Open ${p.repo_path} in VS Code`}
                        href={`vscode://file${p.repo_path}`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        ↗
                      </a>
                    )}
                    {p.project_id !== props.selectedId && (
                      <button
                        class="btn ghost sm"
                        data-test="pm-select"
                        onClick={() => props.onSelect(p.project_id)}
                      >
                        Select
                      </button>
                    )}
                    {p.registered && !p.open && (
                      <button
                        class="btn ghost sm"
                        data-test="pm-open"
                        disabled={rowBusy}
                        title="Start this project's runtime"
                        onClick={() => props.onOpen(p.project_id)}
                      >
                        Open
                      </button>
                    )}
                    {p.open &&
                      (confirmStop === p.project_id ? (
                        <span class="pm-confirm" data-test="pm-confirm-stop">
                          <span class="pm-warn">
                            Stop {running} running agent{running === 1 ? '' : 's'} in «{p.name}»?
                          </span>
                          <button
                            class="btn danger sm"
                            disabled={rowBusy}
                            onClick={() => {
                              setConfirmStop(null);
                              props.onCloseProject(p.project_id);
                            }}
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
                          data-test="pm-close-project"
                          disabled={rowBusy}
                          title="Stop this project's agents and drop its runtime"
                          onClick={() => {
                            if (running > 0) setConfirmStop(p.project_id);
                            else props.onCloseProject(p.project_id);
                          }}
                        >
                          Close
                        </button>
                      ))}
                    {p.registered && (
                      <>
                        <button
                          class="btn ghost sm"
                          data-test="pm-rename"
                          disabled={rowBusy}
                          onClick={() =>
                            setEdit({ id: p.project_id, field: 'name', value: p.name })
                          }
                        >
                          Rename
                        </button>
                        <button
                          class="btn ghost sm"
                          data-test="pm-repoint"
                          disabled={rowBusy}
                          onClick={() =>
                            setEdit({ id: p.project_id, field: 'repo', value: p.repo ?? '' })
                          }
                        >
                          Re-point
                        </button>
                        <button
                          class="btn ghost sm"
                          data-test="pm-account"
                          disabled={rowBusy}
                          title="Set the Claude account (CLAUDE_CONFIG_DIR) for this project"
                          onClick={() =>
                            setEdit({
                              id: p.project_id,
                              field: 'config_dir',
                              value: p.config_dir ?? '',
                            })
                          }
                        >
                          Account
                        </button>
                        <button
                          class="btn ghost sm"
                          data-test="pm-dev-server"
                          disabled={rowBusy}
                          title="Configure a local dev-server the dashboard can Start/Stop"
                          onClick={() =>
                            setDevEdit({
                              id: p.project_id,
                              start: p.dev_server?.start ?? '',
                              stop: p.dev_server?.stop ?? '',
                              url: p.dev_server?.url ?? '',
                            })
                          }
                        >
                          Dev server
                        </button>
                        {confirmRemove === p.project_id ? (
                          <span class="pm-confirm" data-test="pm-confirm-remove">
                            <button
                              class="btn danger sm"
                              disabled={rowBusy}
                              onClick={() => {
                                setConfirmRemove(null);
                                void run(p.project_id, () => hostApi.removeProject(p.project_id));
                              }}
                            >
                              Remove
                            </button>
                            <button class="btn ghost sm" onClick={() => setConfirmRemove(null)}>
                              Keep
                            </button>
                          </span>
                        ) : (
                          <button
                            class="btn danger sm"
                            data-test="pm-remove"
                            disabled={rowBusy || p.open}
                            title={
                              p.open
                                ? 'close the project first'
                                : 'unregister (keeps task data on disk)'
                            }
                            onClick={() => setConfirmRemove(p.project_id)}
                          >
                            Remove
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div class="modal-actions" style="justify-content:space-between">
          <button class="btn sm" data-test="pm-add" onClick={props.onAdd}>
            + Add / import project
          </button>
          <button class="btn ghost sm" onClick={props.onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
