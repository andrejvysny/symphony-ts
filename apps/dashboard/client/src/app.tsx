import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  hostApi,
  projectApi,
  type BoardIssueDTO,
  type ClaudeUsageLimits,
  type PipelinePatch,
  type ProjectDTO,
} from './api.js';
import { ProjectApiProvider } from './api-context.js';
import { ActivityBadge } from './activity-badge.js';
import { Board, type Live } from './board.js';
import { AgentDrawer } from './agent-drawer.js';
import { AgentsView } from './agents.js';
import { CreateTicketModal, TicketModal } from './modals.js';
import { PipelineView } from './pipeline.js';
import { placeAll } from './pipeline-model.js';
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
import { ThemeToggle } from './util.js';

type Tab = 'board' | 'agents' | 'factory' | 'sequence';

export function App() {
  const d = useDashboard();
  const [now, setNow] = useState(() => Date.now());
  const [tab, setTab] = useState<Tab>('board');
  const [usage, setUsage] = useState<ClaudeUsageLimits | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [createStateId, setCreateStateId] = useState<string | null>(null);
  const [opened, setOpenIssue] = useState<BoardIssueDTO | null>(null);
  const [planIssue, setPlanIssue] = useState<BoardIssueDTO | null>(null);
  /** What the agent drawer follows: a ticket id (implementer) or a stage key (reviewer, …). */
  const [agentKey, setAgentKey] = useState<string | null>(null);
  /** Agent to open in the roster; '' for the pipeline settings. */
  const [rosterFocus, setRosterFocus] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [onlyYou, setOnlyYou] = useState(false);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showNewProject, setShowNewProject] = useState(false);
  const [showManageProjects, setShowManageProjects] = useState(false);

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
    setAgentKey(null);
    setQuery('');
    setOnlyYou(false);
    setHoverId(null);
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

  const pipeline = view?.pipeline ?? null;
  const placed = useMemo(
    () => (board && meta ? placeAll(board, pipeline, meta) : new Map()),
    [board, pipeline, meta],
  );
  // The open ticket follows the board; one that vanished from it stays as it was.
  const openIssue = opened ? (issuesById.get(opened.id) ?? opened) : null;

  const live: Live = useMemo(
    () => ({
      sessions: sessionsById,
      blocked: new Map((snap?.blocked ?? []).map((b) => [b.issue_id, b])),
      retry: new Map((snap?.retrying ?? []).map((r) => [r.issue_id, r])),
      meta,
      pipeline,
      placed,
      now,
    }),
    [sessionsById, snap, meta, pipeline, placed, now],
  );

  const states = board?.states ?? [];
  /** Run one action on the board, then show its result (or why it failed). */
  const act = async (fn: () => Promise<unknown>) => {
    d.setError(null);
    try {
      await fn();
      refresh();
    } catch (e) {
      d.setError((e as Error).message);
    }
  };
  const move = (issueId: string, stateId: string) => {
    if (!api) return;
    void act(async () => {
      await api.moveIssue(issueId, stateId);
      // Moved to where agents take work from: let one start now instead of at the next poll.
      if (stateId === states.find((s) => s.name === meta?.active_states[0])?.id)
        await api.refresh();
    });
  };
  const moveTo = (issue: BoardIssueDTO, target: (typeof states)[number] | undefined) => {
    if (target) move(issue.id, target.id);
  };
  const patchPipeline = (patch: PipelinePatch) => void act(() => d.patchPipeline(patch));
  const configure = (agentId: string | null) => {
    setRosterFocus(agentId ?? '');
    setTab('agents');
  };

  const onProjectCreated = (p: ProjectDTO) => {
    setShowNewProject(false);
    void d.refreshProjects();
    d.setSelectedId(p.project_id);
  };

  const selectedRow = projects.find((p) => p.project_id === selectedId) ?? null;
  const activeTab =
    (tab === 'sequence' && !caps?.order) || (tab === 'factory' && !caps?.factory) ? 'board' : tab;
  const ready = view?.status === 'ready' || (view?.status === 'error' && board !== null);
  const needsYou = [...placed.values()].filter((p) => p.at.state === 'you').length;
  const tabs: Array<{ id: Tab; name: string; title: string }> = [
    { id: 'board', name: 'Board', title: 'Tickets and the pipeline (1)' },
    { id: 'agents', name: 'Agents', title: 'Who works, and who reviews (2)' },
    ...(caps?.factory
      ? [{ id: 'factory' as const, name: 'Factory', title: 'Build a whole specification (3)' }]
      : []),
    ...(caps?.order
      ? [{ id: 'sequence' as const, name: 'Sequence', title: 'Order the backlog (4)' }]
      : []),
  ];

  // Keyboard: Esc closes the topmost layer; single keys work while nothing is being typed. A layout
  // effect, so that a quick second key already sees what the first one changed.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showSettings) setShowSettings(false);
        else if (showCreate) setShowCreate(false);
        else if (planIssue) setPlanIssue(null);
        else if (openIssue) setOpenIssue(null);
        else if (agentKey) setAgentKey(null);
        else if (query) setQuery('');
        else return;
        e.preventDefault();
        return;
      }
      const el = e.target as HTMLElement | null;
      if (
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        el?.closest('input,textarea,select,[contenteditable]')
      )
        return;
      if (
        showSettings ||
        showCreate ||
        planIssue ||
        openIssue ||
        showNewProject ||
        showManageProjects
      )
        return;
      if (!ready) return;
      const nth = tabs[Number(e.key) - 1];
      if (nth) setTab(nth.id);
      else if (e.key === 'n') {
        setCreateStateId(null);
        setShowCreate(true);
      } else if (e.key === '/') {
        setTab('board');
        setTimeout(() => searchRef.current?.focus());
      } else if (e.key === 'p')
        document.querySelector<HTMLElement>('[data-test="pipeline-toggle"]')?.click();
      else return;
      e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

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
          </div>
          <div class="right">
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

        {ready && (
          <nav class="viewbar" aria-label="Views">
            <div class="tabs">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  class={activeTab === t.id ? 'on' : ''}
                  aria-current={activeTab === t.id ? 'page' : undefined}
                  data-test={`tab-${t.id}`}
                  title={t.title}
                  onClick={() => {
                    setRosterFocus(null);
                    setTab(t.id);
                  }}
                >
                  {t.name}
                  {t.id === 'agents' && sessions.length > 0 && <i>{sessions.length}</i>}
                </button>
              ))}
            </div>
            <span class="fill" />
            {activeTab === 'board' && (
              <>
                {(needsYou > 0 || onlyYou) && (
                  <button
                    class={`btn sm you${onlyYou ? ' on' : ''}`}
                    aria-pressed={onlyYou}
                    data-test="only-you"
                    title="Show only the tickets that wait for you"
                    onClick={() => setOnlyYou((v) => !v)}
                  >
                    {needsYou} need{needsYou === 1 ? 's' : ''} you
                  </button>
                )}
                <input
                  ref={searchRef}
                  class="search"
                  type="search"
                  data-test="board-search"
                  placeholder="Search tickets  /"
                  aria-label="Search tickets"
                  value={query}
                  onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
                />
              </>
            )}
            {caps?.dev_server && <DevServerControls />}
            <button
              class="btn primary sm"
              data-test="new-ticket"
              title="New ticket (N)"
              onClick={() => {
                setCreateStateId(null);
                setShowCreate(true);
              }}
            >
              New ticket
            </button>
          </nav>
        )}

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
          <>
            {pipeline && (
              <PipelineView
                key={`p-${selectedId}`}
                overview={pipeline}
                placed={placed}
                sessions={sessionsById}
                focusId={hoverId}
                onFocus={setHoverId}
                onOpenTicket={setOpenIssue}
                onOpenAgent={setAgentKey}
                onPatch={patchPipeline}
                onConfigure={configure}
              />
            )}
            <Board
              key={selectedId}
              board={board}
              live={live}
              query={query}
              onlyYou={onlyYou}
              onMove={move}
              onOpen={setOpenIssue}
              onUnblock={(id) => void act(async () => api?.unblock(id))}
              onOpenAgent={setAgentKey}
              onAssign={(i) =>
                moveTo(
                  i,
                  states.find((s) => s.name === meta?.active_states[0]),
                )
              }
              onAccept={(i) =>
                moveTo(
                  i,
                  states.find((s) => s.type === 'completed'),
                )
              }
              onHover={setHoverId}
              onAdd={(stateId) => {
                setCreateStateId(stateId);
                setShowCreate(true);
              }}
            />
          </>
        )}

        {selectedId && board && activeTab === 'agents' && (
          <AgentsView
            key={`${selectedId}:${rosterFocus}`}
            sessions={sessions}
            issuesById={issuesById}
            overview={pipeline}
            focus={rosterFocus}
            now={now}
            onOpen={setAgentKey}
            onPatch={d.patchPipeline}
          />
        )}

        {selectedId && board && activeTab === 'factory' && (
          <FactoryView
            key={selectedId}
            overview={pipeline}
            onOpenAgent={setAgentKey}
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
            meta={meta}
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
            key={openIssue.id}
            issue={openIssue}
            states={states}
            session={sessionsById.get(openIssue.id)}
            meta={meta}
            overview={pipeline}
            at={placed.get(openIssue.id)?.at}
            onClose={() => setOpenIssue(null)}
            onChanged={refresh}
            onOpenAgent={(key) => {
              setOpenIssue(null);
              setAgentKey(key);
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

        {agentKey && api && (
          <AgentDrawer
            key={agentKey}
            sessionKey={agentKey}
            session={sessionsById.get(agentKey)}
            issue={issuesById.get(agentKey.split(':').at(-1)!)}
            overview={pipeline}
            meta={meta}
            now={now}
            onClose={() => setAgentKey(null)}
            onOpenTicket={(i) => {
              setAgentKey(null);
              setOpenIssue(i);
            }}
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
            onClose={() => setShowManageProjects(false)}
            onChanged={() => {
              void d.refreshProjects();
              refresh();
            }}
            onSelect={(id) => {
              setShowManageProjects(false);
              d.setSelectedId(id);
            }}
            onOpen={(id) => void d.openProject(id)}
            onCloseProject={(id) => void d.closeProject(id)}
            onAdd={() => {
              setShowManageProjects(false);
              setShowNewProject(true);
            }}
          />
        )}

        {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}
      </div>
    </ProjectApiProvider>
  );
}
