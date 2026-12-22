import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import {
  hostApi,
  projectApi,
  type BoardIssueDTO,
  type ClaudeUsageLimits,
  type ProjectDTO,
} from './api.js';
import { ProjectApiProvider } from './api-context.js';
import { ActivityBadge } from './activity-badge.js';
import { Board, type Live } from './board.js';
import { AgentDrawer, AgentsView } from './agents.js';
import { CreateTicketModal, TicketModal } from './modals.js';
import { PlanModal } from './plan.js';
import { FactoryView } from './factory.js';
import { SequenceView } from './sequence.js';
import { CreateProjectModal, ProjectSwitcher } from './projects.js';
import { ManageProjectsModal } from './manage-projects.js';
import { ProjectClosedPanel, ProjectPicker } from './project-panels.js';
import { DevServerControls } from './devserver.js';
import { SettingsModal } from './settings.js';
import { UsageGauge } from './usage-gauge.js';
import { useDashboard } from './use-dashboard.js';
import { LiveDot, ThemeToggle } from './util.js';

export function App() {
  const d = useDashboard();
  const [now, setNow] = useState(() => Date.now());
  const [tab, setTab] = useState<'board' | 'agents' | 'sequence' | 'factory'>('board');
  const [usage, setUsage] = useState<ClaudeUsageLimits | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [createStateId, setCreateStateId] = useState<string | null>(null);
  const [openIssue, setOpenIssue] = useState<BoardIssueDTO | null>(null);
  const [planIssue, setPlanIssue] = useState<BoardIssueDTO | null>(null);
  const [agentIssueId, setAgentIssueId] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showNewProject, setShowNewProject] = useState(false);
  const [showManageProjects, setShowManageProjects] = useState(false);
  // When set, the manage-projects modal opens straight into this project's dev-server editor.
  const [manageDevEditId, setManageDevEditId] = useState<string | null>(null);

  const { selectedId, view, activity, projects, hostCaps, settings, revalidate } = d;
  const api = useMemo(() => (selectedId ? projectApi(selectedId) : null), [selectedId]);
  const refresh = useCallback(() => {
    if (selectedId) void revalidate(selectedId);
  }, [selectedId, revalidate]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // Switching projects invalidates every issue-scoped surface — a ticket id means nothing elsewhere.
  useEffect(() => {
    setOpenIssue(null);
    setPlanIssue(null);
    setAgentIssueId(null);
    setShowCreate(false);
    setCreateStateId(null);
  }, [selectedId]);

  // Claude usage limits are per ACCOUNT, and a project can pin its own — so the gauge follows the
  // selection. Polled on its own slow cadence (90s); the server caches the upstream call.
  useEffect(() => {
    if (!hostCaps?.usage_limits) {
      setUsage(null);
      return;
    }
    let cancelled = false;
    const pull = () =>
      hostApi
        .usageLimits(selectedId ?? undefined)
        .then((u) => {
          if (!cancelled) setUsage(u);
        })
        .catch(() => undefined);
    void pull();
    const id = setInterval(() => void pull(), 90000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [hostCaps?.usage_limits, selectedId]);

  // Only label the gauge with an account name when open projects actually span >1
  // CLAUDE_CONFIG_DIR — otherwise there's nothing ambiguous to disambiguate.
  const accountLabel = useMemo(() => {
    const open = projects.filter((p) => p.open);
    const dirs = new Set(open.map((p) => p.config_dir ?? ''));
    if (dirs.size <= 1) return undefined;
    const configDir = projects.find((p) => p.project_id === selectedId)?.config_dir;
    if (!configDir) return 'default';
    return configDir.split('/').filter(Boolean).pop() ?? configDir;
  }, [projects, selectedId]);

  const board = view?.board ?? null;
  const meta = view?.meta ?? null;
  const snap = view?.snap ?? null;
  const caps = view?.caps ?? null;
  const sessions = view?.sessions ?? [];

  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.issue_id, s])), [sessions]);
  const issuesById = useMemo(() => {
    const m = new Map<string, BoardIssueDTO>();
    for (const list of Object.values(board?.columns ?? {})) for (const i of list) m.set(i.id, i);
    return m;
  }, [board]);

  const live: Live = useMemo(
    () => ({
      sessions: sessionsById,
      blocked: new Map((snap?.blocked ?? []).map((b) => [b.issue_id, b])),
      retry: new Map((snap?.retrying ?? []).map((r) => [r.issue_id, r])),
      meta,
      now,
    }),
    [sessionsById, snap, meta, now],
  );

  const move = async (issueId: string, stateId: string) => {
    if (!api) return;
    try {
      await api.moveIssue(issueId, stateId);
      refresh();
    } catch (e) {
      d.setError((e as Error).message);
    }
  };
  const unblock = async (issueId: string) => {
    if (!api) return;
    try {
      await api.unblock(issueId);
      refresh();
    } catch (e) {
      d.setError((e as Error).message);
    }
  };

  const onProjectCreated = (p: ProjectDTO) => {
    setShowNewProject(false);
    void d.refreshProjects();
    d.setSelectedId(p.project_id);
  };

  const states = board?.states ?? [];
  // Count only the states the board actually shows (lanes = backlog+active+review, plus Done rail).
  const visibleStateCount = meta
    ? states.filter((s) => {
        const lanes = new Set(
          [meta.backlog_state, ...meta.active_states, meta.review_state].filter(Boolean),
        );
        return lanes.has(s.name) || s.type === 'completed';
      }).length
    : states.length;
  const pollMs = meta?.poll_interval_ms ?? settings?.polling.interval_ms ?? null;
  const backend = meta?.backend ?? settings?.agent.backend ?? null;

  // The capacity gauge is HOST-wide now: the shared slot budget across every open project.
  const running = activity?.global.running ?? 0;
  const maxAgents = activity?.global.max_concurrent_agents ?? 0;
  const slotsFree = activity?.global.slots_free ?? 0;
  const bars = Math.min(Math.max(maxAgents, running, 1), 8);

  const selectedRow = projects.find((p) => p.project_id === selectedId) ?? null;
  const activeTab =
    (tab === 'sequence' && !caps?.order) || (tab === 'factory' && !caps?.factory) ? 'board' : tab;
  const ready = view?.status === 'ready' || (view?.status === 'error' && board !== null);

  return (
    <ProjectApiProvider api={api}>
      <div class="app">
        <header class="topbar">
          <div class="left">
            <div class="brand">
              <span class="mark">
                <i />
              </span>
              <b>Symphony</b>
            </div>
            {hostCaps?.projects && (
              <>
                <span class="sep" />
                <ProjectSwitcher
                  projects={projects}
                  activity={activity}
                  selectedId={selectedId}
                  busyId={d.lifecycleBusy}
                  onSelect={d.setSelectedId}
                  onOpen={(id) => void d.openProject(id)}
                  onClose={(id) => void d.closeProject(id)}
                  onNew={() => setShowNewProject(true)}
                  onManage={() => setShowManageProjects(true)}
                />
              </>
            )}
            <span class="sep" />
            <span class="topmeta">
              {board ? `${visibleStateCount} states` : `${projects.length} projects`}
              {pollMs !== null ? ` · poll ${Math.round(pollMs / 1000)}s` : ''}
              {backend ? ` · ${backend}` : ''}
            </span>
          </div>
          <div class="right">
            <div class="gauge" data-test="capacity">
              {running > 0 ? <LiveDot /> : <span class="swatch" style="background:var(--faint)" />}
              <span class="val">
                {running}
                <span> / {maxAgents || '—'}</span>
              </span>
              <span class="cap" title={`${slotsFree} slot(s) free`}>
                running · {slotsFree} free
              </span>
              <span class="bars">
                {Array.from({ length: bars }, (_, k) => (
                  <i key={k} class={k < running ? 'on' : ''} />
                ))}
              </span>
            </div>
            <ActivityBadge
              activity={activity}
              projects={projects}
              selectedId={selectedId}
              onSelect={d.setSelectedId}
            />
            <UsageGauge
              usage={usage}
              now={now}
              {...(accountLabel ? { account: accountLabel } : {})}
            />
            <div class="tabs">
              <button class={activeTab === 'board' ? 'on' : ''} onClick={() => setTab('board')}>
                Board
              </button>
              <button
                class={activeTab === 'agents' ? 'on' : ''}
                data-test="tab-agents"
                onClick={() => setTab('agents')}
              >
                Agents
              </button>
              {caps?.factory && (
                <button
                  class={activeTab === 'factory' ? 'on' : ''}
                  data-test="tab-factory"
                  onClick={() => setTab('factory')}
                >
                  Factory
                </button>
              )}
              {caps?.order && (
                <button
                  class={activeTab === 'sequence' ? 'on' : ''}
                  data-test="tab-sequence"
                  onClick={() => setTab('sequence')}
                >
                  Sequence
                </button>
              )}
            </div>
            {ready && caps?.dev_server && <DevServerControls />}
            {ready && hostCaps?.projects && !caps?.dev_server && selectedId && (
              <button
                class="btn ghost sm"
                data-test="dev-server-setup"
                title="Configure a local dev server to Start/Stop from here"
                onClick={() => {
                  setManageDevEditId(selectedId);
                  setShowManageProjects(true);
                }}
              >
                + Dev server
              </button>
            )}
            {ready && (
              <button
                class="btn primary"
                data-test="new-ticket"
                onClick={() => {
                  setCreateStateId(null);
                  setShowCreate(true);
                }}
              >
                + New ticket
              </button>
            )}
            <ThemeToggle />
            {hostCaps?.settings && (
              <button
                class="iconbtn"
                data-test="open-settings"
                title="Settings"
                onClick={() => setShowSettings(true)}
              >
                ⚙
              </button>
            )}
          </div>
        </header>

        {d.error && <div class="err-banner">⚠ {d.error}</div>}
        {d.notice && (
          <div class="info-banner" data-test="notice">
            {d.notice}
          </div>
        )}
        {view?.status === 'error' && view.error && (
          <div class="err-banner" data-test="view-error">
            ⚠ {view.error}
          </div>
        )}

        {snap?.merge_failures?.length ? (
          <div class="err-banner" data-test="merge-failures">
            ⚠ Auto-merge failed for {snap.merge_failures.map((m) => m.issue_identifier).join(', ')}{' '}
            — the branch is preserved; merge it manually.
          </div>
        ) : null}

        {snap?.usage_limited_until ? (
          <div class="err-banner" data-test="usage-limited">
            Claude usage limit reached — work continues automatically at{' '}
            {new Date(snap.usage_limited_until).toLocaleString()}.
          </div>
        ) : null}

        {!d.projectsLoaded && <div class="center">connecting…</div>}

        {d.projectsLoaded && projects.length === 0 && (
          <div class="center" data-test="no-project">
            <div class="project-empty">
              <div class="pe-mark">
                <i />
              </div>
              <div class="pe-title">No projects yet</div>
              <div class="pe-sub">
                Symphony has no projects registered. Create or import a folder to start delegating
                tasks to agents — you can run several projects at once.
              </div>
              <div class="pe-actions">
                <button
                  class="btn primary sm"
                  data-test="pe-create"
                  onClick={() => setShowNewProject(true)}
                >
                  Create / import project
                </button>
              </div>
            </div>
          </div>
        )}

        {d.projectsLoaded && projects.length > 0 && !selectedId && (
          <ProjectPicker
            projects={projects}
            activity={activity}
            busyId={d.lifecycleBusy}
            onSelect={d.setSelectedId}
            onOpen={(id) => void d.openProject(id)}
            onNew={() => setShowNewProject(true)}
          />
        )}

        {selectedId && view?.status === 'closed' && (
          <ProjectClosedPanel
            name={selectedRow?.name ?? selectedId}
            lastError={selectedRow?.last_error ?? null}
            busy={d.lifecycleBusy === selectedId}
            onOpen={() => void d.openProject(selectedId)}
            onPickAnother={() => d.setSelectedId(null)}
          />
        )}

        {selectedId && view && view.status !== 'closed' && !board && (
          <div class="center">
            {view.status === 'error' ? 'could not load this project' : 'loading…'}
          </div>
        )}

        {selectedId && board && activeTab === 'board' && (
          <Board
            key={selectedId}
            board={board}
            live={live}
            onMove={move}
            onOpen={setOpenIssue}
            onUnblock={unblock}
            onOpenAgent={setAgentIssueId}
            onAdd={(stateId) => {
              setCreateStateId(stateId);
              setShowCreate(true);
            }}
          />
        )}

        {selectedId && board && activeTab === 'agents' && (
          <AgentsView
            key={selectedId}
            sessions={sessions}
            issuesById={issuesById}
            now={now}
            onOpen={setAgentIssueId}
          />
        )}

        {selectedId && board && activeTab === 'factory' && (
          <FactoryView
            key={selectedId}
            onOpenTicket={(id) => setOpenIssue(issuesById.get(id) ?? null)}
            onChanged={refresh}
          />
        )}

        {selectedId && board && activeTab === 'sequence' && (
          <SequenceView key={selectedId} board={board} meta={meta} onChanged={refresh} />
        )}

        {showCreate && api && (
          <CreateTicketModal
            states={states}
            preselectedStateId={createStateId}
            onClose={() => setShowCreate(false)}
            onCreated={() => {
              setShowCreate(false);
              refresh();
            }}
          />
        )}

        {openIssue && api && (
          <TicketModal
            issue={openIssue}
            states={states}
            session={sessionsById.get(openIssue.id)}
            meta={meta}
            onClose={() => setOpenIssue(null)}
            onChanged={refresh}
            onViewRunningAgent={(id) => {
              setOpenIssue(null);
              setTab('agents');
              setAgentIssueId(id);
            }}
            onOpenPlan={(issue) => {
              setOpenIssue(null);
              setPlanIssue(issue);
            }}
          />
        )}

        {planIssue && api && (
          <PlanModal
            issue={planIssue}
            meta={meta}
            onClose={() => setPlanIssue(null)}
            onChanged={refresh}
          />
        )}

        {agentIssueId && api && (
          <AgentDrawer
            issueId={agentIssueId}
            session={sessionsById.get(agentIssueId)}
            issue={issuesById.get(agentIssueId)}
            meta={meta}
            now={now}
            onClose={() => setAgentIssueId(null)}
            onAfterAction={refresh}
          />
        )}

        {showNewProject && (
          <CreateProjectModal
            onClose={() => setShowNewProject(false)}
            onCreated={onProjectCreated}
          />
        )}

        {showManageProjects && (
          <ManageProjectsModal
            projects={projects}
            activity={activity}
            selectedId={selectedId}
            busyId={d.lifecycleBusy}
            {...(manageDevEditId ? { initialDevEditId: manageDevEditId } : {})}
            onClose={() => {
              setShowManageProjects(false);
              setManageDevEditId(null);
            }}
            onChanged={() => {
              void d.refreshProjects();
              refresh();
            }}
            onSelect={(id) => {
              setShowManageProjects(false);
              setManageDevEditId(null);
              d.setSelectedId(id);
            }}
            onOpen={(id) => void d.openProject(id)}
            onCloseProject={(id) => void d.closeProject(id)}
            onAdd={() => {
              setShowManageProjects(false);
              setManageDevEditId(null);
              setShowNewProject(true);
            }}
          />
        )}

        {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}
      </div>
    </ProjectApiProvider>
  );
}
