/**
 * The dashboard's whole client-side store: host state (projects / activity / capabilities /
 * settings) plus a small LRU cache of per-project views.
 *
 * The load-bearing decision: **switching projects is a pure VIEW switch**. Every open project keeps
 * running on the server; selecting another one only re-points what this tab renders — it sets
 * `selectedId`, paints the cached view if there is one, and revalidates in the background. There is
 * no server call and no "switching…" state.
 */

import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  ApiError,
  hostApi,
  projectApi,
  type ActivityDTO,
  type BoardChangedCounts,
  type BoardData,
  type DashboardEvent,
  type HelloEvent,
  type HostCapabilities,
  type PipelineOverview,
  type PipelinePatch,
  type ProjectCapabilities,
  type ProjectDTO,
  type RuntimeInfo,
  type SessionInfo,
  type SettingsDTO,
  type StateSnapshot,
} from './api.js';

/** Where the operator's last selection is remembered across reloads. */
export const SELECTED_KEY = 'symphony.selectedProjectId';

/** How many project views stay hydrated in memory (the selected one is never evicted). */
const VIEW_CAP = 4;
/** Collapse a burst of `board_changed` pushes into one refetch of the selected project. */
const BOARD_DEBOUNCE_MS = 150;
/** SSE is down → poll this often; SSE is healthy → the slow safety net below. */
const UNHEALTHY_POLL_MS = 3000;
const HEALTHY_POLL_MS = 30000;

export type ViewStatus = 'loading' | 'ready' | 'closed' | 'missing' | 'error';

/** Everything one project's board needs, plus how the last fetch went. */
export interface ProjectView {
  board: BoardData | null;
  snap: StateSnapshot | null;
  sessions: SessionInfo[];
  meta: RuntimeInfo | null;
  caps: ProjectCapabilities | null;
  /** Null while unknown; the board works without it. */
  pipeline: PipelineOverview | null;
  status: ViewStatus;
  error: string | null;
  fetchedAt: number;
}

const EMPTY_VIEW: ProjectView = {
  board: null,
  snap: null,
  sessions: [],
  meta: null,
  caps: null,
  pipeline: null,
  status: 'loading',
  error: null,
  fetchedAt: 0,
};

/** Insert/replace a view, keeping insertion order as the LRU and never evicting `keep`. */
function putView(
  views: Map<string, ProjectView>,
  projectId: string,
  view: ProjectView,
  keep: string | null,
): Map<string, ProjectView> {
  const next = new Map(views);
  next.delete(projectId);
  next.set(projectId, view);
  for (const id of next.keys()) {
    if (next.size <= VIEW_CAP) break;
    if (id === projectId || id === keep) continue;
    next.delete(id);
  }
  return next;
}

/** Map a failed scoped fetch onto the view status the UI branches on. */
function statusForError(e: unknown): ViewStatus {
  if (e instanceof ApiError) {
    if (e.status === 409 && e.code === 'project_not_open') return 'closed';
    if (e.status === 404) return 'missing';
  }
  return 'error';
}

/**
 * Fold a pushed `board_changed` into the activity badge without refetching: patch that project's
 * counters, then re-derive the global totals from the per-project rows.
 */
function applyBoardCounts(
  activity: ActivityDTO | null,
  projectId: string,
  counts: BoardChangedCounts,
): ActivityDTO | null {
  if (!activity || !activity.projects.some((p) => p.project_id === projectId)) return activity;
  const projects = activity.projects.map((p) =>
    p.project_id === projectId
      ? {
          ...p,
          running: counts.running,
          blocked: counts.blocked,
          retrying: counts.retrying,
          paused: counts.paused,
          merge_failures: counts.merge_failures,
        }
      : p,
  );
  const running = projects.reduce((n, p) => n + p.running, 0);
  const blocked = projects.reduce((n, p) => n + p.blocked, 0);
  return {
    global: {
      ...activity.global,
      running,
      blocked,
      slots_free: Math.max(0, activity.global.max_concurrent_agents - running),
    },
    projects,
  };
}

/** Pick the project to render on boot: the remembered one, else the (first) open one, else none. */
function pickInitial(list: ProjectDTO[], stored: string | null): string | null {
  if (stored && list.some((p) => p.project_id === stored)) return stored;
  const open = list.filter((p) => p.open);
  return open[0]?.project_id ?? null;
}

function readStored(): string | null {
  try {
    return localStorage.getItem(SELECTED_KEY);
  } catch {
    return null;
  }
}

function writeStored(id: string | null): void {
  try {
    if (id) localStorage.setItem(SELECTED_KEY, id);
    else localStorage.removeItem(SELECTED_KEY);
  } catch {
    /* storage blocked (private mode) — selection just doesn't survive a reload */
  }
}

export function useDashboard() {
  const [hostCaps, setHostCaps] = useState<HostCapabilities | null>(null);
  const [projects, setProjects] = useState<ProjectDTO[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [activity, setActivity] = useState<ActivityDTO | null>(null);
  const [settings, setSettings] = useState<SettingsDTO | null>(null);
  const [selectedId, setSelected] = useState<string | null>(null);
  const [views, setViews] = useState<Map<string, ProjectView>>(() => new Map());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sseHealthy, setSseHealthy] = useState(false);
  const [lifecycleBusy, setLifecycleBusy] = useState<string | null>(null);

  // Refs the long-lived SSE/poll handlers read (they must not re-subscribe per render).
  const selectedRef = useRef<string | null>(null);
  const viewsRef = useRef(views);
  const serverIdRef = useRef<string | null>(null);
  viewsRef.current = views;

  const setSelectedId = useCallback((id: string | null) => {
    selectedRef.current = id;
    writeStored(id);
    setSelected(id);
  }, []);

  const dropView = useCallback((projectId: string) => {
    setViews((v) => {
      if (!v.has(projectId)) return v;
      const next = new Map(v);
      next.delete(projectId);
      return next;
    });
  }, []);

  const refreshProjects = useCallback(async (): Promise<ProjectDTO[] | null> => {
    try {
      const { projects: rows } = await hostApi.projects();
      setProjects(rows);
      setProjectsLoaded(true);
      return rows;
    } catch (e) {
      setProjectsLoaded(true);
      setError((e as Error).message);
      return null;
    }
  }, []);

  const refreshActivity = useCallback(async () => {
    try {
      setActivity(await hostApi.activity());
    } catch {
      /* the badge just keeps its last known numbers */
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    try {
      setSettings(await hostApi.settings());
    } catch {
      /* settings are optional — the modal surfaces its own error */
    }
  }, []);

  /** Refetch one project's whole bundle. Never throws: failures land in the view's status. */
  const revalidate = useCallback(async (projectId: string) => {
    const api = projectApi(projectId);
    try {
      const [board, state, sessions, meta, caps, pipeline] = await Promise.all([
        api.board(),
        api.state(),
        api.sessions(),
        api.meta(),
        api.capabilities(),
        api.pipeline().catch(() => null),
      ]);
      setViews((v) =>
        putView(
          v,
          projectId,
          {
            board,
            snap: state,
            sessions: sessions.sessions,
            meta,
            caps,
            // A server without the endpoint answers something else entirely.
            pipeline: pipeline?.agents ? pipeline : null,
            status: 'ready',
            error: null,
            fetchedAt: Date.now(),
          },
          selectedRef.current,
        ),
      );
    } catch (e) {
      const status = statusForError(e);
      setViews((v) =>
        putView(
          v,
          projectId,
          {
            ...(v.get(projectId) ?? EMPTY_VIEW),
            // A closed/removed project must not keep rendering a stale board under the panel;
            // a transient error keeps what we had so the UI doesn't flash empty.
            ...(status === 'closed' || status === 'missing' ? { board: null, sessions: [] } : {}),
            status,
            error: (e as Error).message,
            fetchedAt: Date.now(),
          },
          selectedRef.current,
        ),
      );
    }
  }, []);

  // ---- boot ----

  useEffect(() => {
    void hostApi
      .capabilities()
      .then((c) => {
        setHostCaps(c);
        if (c.settings) void refreshSettings();
      })
      .catch(() => undefined);
    void refreshActivity();
    void refreshProjects().then((rows) => {
      if (!rows) return;
      setSelectedId(pickInitial(rows, readStored()));
    });
  }, [refreshActivity, refreshProjects, refreshSettings, setSelectedId]);

  // Selecting a project paints the cache immediately (if any) and revalidates in the background.
  useEffect(() => {
    if (!selectedId) return;
    if (!viewsRef.current.has(selectedId)) {
      setViews((v) => putView(v, selectedId, { ...EMPTY_VIEW }, selectedId));
    }
    void revalidate(selectedId);
  }, [selectedId, revalidate]);

  // A selected project the server no longer knows about: clear the selection → picker.
  useEffect(() => {
    if (!selectedId) return;
    if (views.get(selectedId)?.status !== 'missing') return;
    const name = projects.find((p) => p.project_id === selectedId)?.name ?? selectedId;
    setNotice(`"${name}" no longer exists — pick another project.`);
    dropView(selectedId);
    setSelectedId(null);
  }, [selectedId, views, projects, dropView, setSelectedId]);

  // ---- one event stream for the app's lifetime ----

  useEffect(() => {
    const es = hostApi.eventStream();
    let boardTimer: ReturnType<typeof setTimeout> | undefined;

    const revalidateSelectedSoon = () => {
      if (boardTimer !== undefined) return;
      boardTimer = setTimeout(() => {
        boardTimer = undefined;
        const id = selectedRef.current;
        if (id) void revalidate(id);
      }, BOARD_DEBOUNCE_MS);
    };

    es.onopen = () => setSseHealthy(true);
    es.onerror = () => setSseHealthy(false);

    es.addEventListener('hello', (raw) => {
      setSseHealthy(true);
      let hello: HelloEvent;
      try {
        hello = JSON.parse((raw as MessageEvent).data as string) as HelloEvent;
      } catch {
        return;
      }
      // A different server process: every cached id/session may be stale — resync from scratch.
      if (serverIdRef.current !== null && serverIdRef.current !== hello.server_id) {
        setViews(new Map());
        void refreshProjects();
        const id = selectedRef.current;
        if (id) void revalidate(id);
      }
      serverIdRef.current = hello.server_id;
      setActivity(hello.activity);
    });

    es.onmessage = (m) => {
      let ev: DashboardEvent;
      try {
        ev = JSON.parse(m.data as string) as DashboardEvent;
      } catch {
        return;
      }
      switch (ev.type) {
        case 'board_changed':
          setActivity((a) => applyBoardCounts(a, ev.project_id, ev.counts));
          if (ev.project_id === selectedRef.current) revalidateSelectedSoon();
          break;
        case 'settings_changed':
          void refreshSettings();
          void refreshActivity();
          if (selectedRef.current) void revalidate(selectedRef.current);
          break;
        case 'dev_server_changed': {
          const { project_id, running } = ev;
          setProjects((list) =>
            list.map((p) =>
              p.project_id === project_id ? { ...p, dev_server_running: running } : p,
            ),
          );
          setActivity((a) =>
            a
              ? {
                  ...a,
                  projects: a.projects.map((p) =>
                    p.project_id === project_id ? { ...p, dev_server_running: running } : p,
                  ),
                }
              : a,
          );
          break;
        }
        default: {
          // project_opened / _closed / _created / _updated / _removed / _error
          void refreshProjects();
          void refreshActivity();
          const isSelected = ev.project_id === selectedRef.current;
          if (ev.type === 'project_closed' || ev.type === 'project_removed')
            dropView(ev.project_id);
          if (isSelected) void revalidate(ev.project_id);
          break;
        }
      }
    };

    return () => {
      if (boardTimer !== undefined) clearTimeout(boardTimer);
      es.close();
    };
  }, [dropView, refreshActivity, refreshProjects, refreshSettings, revalidate]);

  // SSE down → poll activity + the selected bundle; SSE up → a slow safety refetch of the selected.
  useEffect(() => {
    const tick = () => {
      const id = selectedRef.current;
      if (!id) return;
      // A closed/removed project would just 409 forever; the `project_opened` push brings it back.
      const status = viewsRef.current.get(id)?.status;
      if (status === 'closed' || status === 'missing') return;
      void revalidate(id);
    };
    if (sseHealthy) {
      const t = setInterval(tick, HEALTHY_POLL_MS);
      return () => clearInterval(t);
    }
    const t = setInterval(() => {
      void refreshActivity();
      tick();
    }, UNHEALTHY_POLL_MS);
    return () => clearInterval(t);
  }, [sseHealthy, refreshActivity, revalidate]);

  // ---- lifecycle actions ----

  const openProject = useCallback(
    async (projectId: string) => {
      setLifecycleBusy(projectId);
      setError(null);
      try {
        await hostApi.openProject(projectId);
        await refreshProjects();
        await refreshActivity();
        if (selectedRef.current === null) setSelectedId(projectId);
        if (selectedRef.current === projectId) await revalidate(projectId);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLifecycleBusy(null);
      }
    },
    [refreshActivity, refreshProjects, revalidate, setSelectedId],
  );

  const closeProject = useCallback(
    async (projectId: string) => {
      setLifecycleBusy(projectId);
      setError(null);
      try {
        await hostApi.closeProject(projectId);
        await refreshProjects();
        await refreshActivity();
        dropView(projectId);
        if (selectedRef.current === projectId) await revalidate(projectId);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLifecycleBusy(null);
      }
    },
    [dropView, refreshActivity, refreshProjects, revalidate],
  );

  /** Change the selected project's pipeline settings. Rejects, so a form can show the reason. */
  const patchPipeline = useCallback(async (patch: PipelinePatch) => {
    const id = selectedRef.current;
    if (!id) return;
    const pipeline = await projectApi(id).updatePipeline(patch);
    setViews((v) => {
      const cur = v.get(id);
      return cur ? new Map(v).set(id, { ...cur, pipeline }) : v;
    });
  }, []);

  const view = selectedId ? (views.get(selectedId) ?? null) : null;

  return {
    hostCaps,
    projects,
    projectsLoaded,
    activity,
    settings,
    selectedId,
    setSelectedId,
    view,
    error,
    setError,
    notice,
    setNotice,
    lifecycleBusy,
    openProject,
    closeProject,
    refreshProjects,
    refreshActivity,
    refreshSettings,
    revalidate,
    patchPipeline,
    dropView,
  };
}
