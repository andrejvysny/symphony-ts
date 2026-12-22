// @vitest-environment happy-dom
/**
 * Smoke coverage for the multi-project shell: switching projects is a pure view switch, the activity
 * badge aggregates every open project, a closed project offers to open itself, and the selection
 * survives a reload (falling back sensibly when the stored id is gone).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { App } from './app.js';
import { SELECTED_KEY } from './use-dashboard.js';
import {
  activity,
  boardIssue,
  boardOf,
  FakeEventSource,
  installEventSource,
  installFetch,
  pipelineOverview,
  project,
  projectActivity,
  projectCaps,
  type FetchStub,
} from './test-support.js';

configure({ testIdAttribute: 'data-test' });

let fetchStub: FetchStub;

beforeEach(() => {
  installEventSource();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

/** The board of `projectId` has been fetched at least once. */
const boardCalls = (projectId: string) =>
  fetchStub.matching(`/api/v1/projects/${projectId}/board`).length;

/** Click the switcher row whose label contains `name`. */
function selectProjectNamed(name: string): void {
  fireEvent.click(screen.getByTestId('project-switcher'));
  const row = screen
    .getAllByTestId('project-item')
    .find((el) => (el.textContent ?? '').includes(name));
  if (!row) throw new Error(`no switcher row for "${name}"`);
  fireEvent.click(row);
}

describe('project selection', () => {
  it('switches the scoped fetch prefix without any server call', async () => {
    fetchStub = installFetch({
      projects: [project('p1', 'Project One'), project('p2', 'Project Two')],
      activity: activity([projectActivity('p1'), projectActivity('p2')]),
    });
    render(<App />);

    await waitFor(() => expect(boardCalls('p1')).toBeGreaterThan(0));
    expect(boardCalls('p2')).toBe(0);

    selectProjectNamed('Project Two');

    await waitFor(() => expect(boardCalls('p2')).toBeGreaterThan(0));
    // A view switch is client-side only: nothing was POSTed (no `projects/switch`, no open/close).
    expect(fetchStub.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(localStorage.getItem(SELECTED_KEY)).toBe('p2');
  });

  it('restores the stored selection, and falls back to the open project when it is gone', async () => {
    localStorage.setItem(SELECTED_KEY, 'p2');
    fetchStub = installFetch({
      projects: [project('p1', 'Project One'), project('p2', 'Project Two')],
      activity: activity([projectActivity('p1'), projectActivity('p2')]),
    });
    const first = render(<App />);
    await waitFor(() => expect(boardCalls('p2')).toBeGreaterThan(0));
    first.unmount();

    // Remount: the stored id still wins over "first open".
    fetchStub = installFetch({
      projects: [project('p1', 'Project One'), project('p2', 'Project Two')],
      activity: activity([projectActivity('p1'), projectActivity('p2')]),
    });
    const second = render(<App />);
    await waitFor(() => expect(boardCalls('p2')).toBeGreaterThan(0));
    expect(boardCalls('p1')).toBe(0);
    second.unmount();

    // A stored id the server no longer lists falls back to the sole open project.
    localStorage.setItem(SELECTED_KEY, 'deleted-project');
    fetchStub = installFetch({
      projects: [project('p1', 'Project One')],
      activity: activity([projectActivity('p1')]),
    });
    render(<App />);
    await waitFor(() => expect(boardCalls('p1')).toBeGreaterThan(0));
    expect(localStorage.getItem(SELECTED_KEY)).toBe('p1');
  });
});

describe('activity badge', () => {
  it('sums every open project and follows pushes for projects that are not selected', async () => {
    fetchStub = installFetch({
      projects: [project('p1', 'Project One'), project('p2', 'Project Two')],
      activity: activity([projectActivity('p1'), projectActivity('p2')]),
    });
    render(<App />);
    await waitFor(() => expect(boardCalls('p1')).toBeGreaterThan(0));

    const es = FakeEventSource.last();
    es.open();
    es.hello({
      server_id: 'server-a',
      api_version: 2,
      seq: 0,
      activity: activity(
        [projectActivity('p1', { running: 1 }), projectActivity('p2', { running: 2, blocked: 1 })],
        6,
      ),
    });

    await waitFor(() => expect(screen.getByTestId('activity-running').textContent).toBe('▶3'));
    expect(screen.getByTestId('activity-blocked').textContent).toBe('▲1');

    const p2BoardCallsBefore = boardCalls('p2');
    es.message({
      type: 'board_changed',
      project_id: 'p2',
      counts: { running: 5, blocked: 0, retrying: 0, paused: 0, merge_failures: 0 },
      seq: 1,
    });

    // 1 (selected p1) + 5 (pushed for p2) — and the non-selected project's board is NOT refetched.
    await waitFor(() => expect(screen.getByTestId('activity-running').textContent).toBe('▶6'));
    expect(screen.getByTestId('activity-blocked').textContent).toBe('▲0');
    expect(boardCalls('p2')).toBe(p2BoardCallsBefore);
  });
});

describe('closed project', () => {
  it('renders the "not running" panel with an Open button on 409 project_not_open', async () => {
    localStorage.setItem(SELECTED_KEY, 'p1');
    fetchStub = installFetch({
      projects: [
        project('p1', 'Project One', { open: false, status: null, counts: null }),
        project('p2', 'Project Two'),
      ],
      activity: activity([projectActivity('p2')]),
      scoped: { p1: { fail: { status: 409, code: 'project_not_open' } } },
    });
    render(<App />);

    const panel = await screen.findByTestId('project-closed');
    expect(panel.textContent).toContain('is not running');
    expect(screen.getByTestId('closed-open').textContent).toContain('Open project');

    fireEvent.click(screen.getByTestId('closed-open'));
    await waitFor(() =>
      expect(
        fetchStub.calls.some((c) => c.url === '/api/v1/projects/p1/open' && c.method === 'POST'),
      ).toBe(true),
    );
  });
});

describe('factory tab', () => {
  it('shows a plan awaiting approval and approves it', async () => {
    fetchStub = installFetch({
      projects: [project('p1', 'Project One')],
      activity: activity([projectActivity('p1')]),
      scoped: {
        p1: {
          capabilities: projectCaps({ factory: true }),
          factory: {
            run: {
              runId: 'f1',
              status: 'awaiting_approval',
              specName: 'spec.md',
              audits: [],
              createdAt: new Date(0).toISOString(),
              plan: {
                summary: 'A small tool',
                requirements: [{ id: 'R1', text: 'It adds' }],
                outOfScope: [],
                assumptions: ['Integers only'],
                tickets: [
                  {
                    key: 'add',
                    title: 'Add numbers',
                    acceptance: ['1+1 is 2'],
                    requirementIds: ['R1'],
                    blockedBy: [],
                    complexity: 'simple',
                  },
                ],
              },
            },
            tickets: [],
            stages: [],
            costUsd: 0.5,
            stuck: false,
          },
        },
      },
    });
    render(<App />);
    fireEvent.click(await screen.findByTestId('tab-factory'));
    const plan = await screen.findByTestId('factory-plan');
    expect(plan.textContent).toContain('Add numbers');
    expect(plan.textContent).toContain('Integers only');
    fireEvent.click(screen.getByTestId('factory-approve'));
    await waitFor(() =>
      expect(fetchStub.matching('/factory/f1/approve').map((c) => c.method)).toEqual(['POST']),
    );
  });
});

describe('board and pipeline', () => {
  const open = (...issues: Array<ReturnType<typeof boardIssue>>) => {
    fetchStub = installFetch({
      projects: [project('p1', 'Project One')],
      activity: activity([projectActivity('p1')]),
      scoped: { p1: { board: boardOf(...issues), pipeline: pipelineOverview() } },
    });
    render(<App />);
  };
  const sent = (method: string) => fetchStub.calls.filter((c) => c.method === method);

  it('assigns a backlog ticket to an agent from its card', async () => {
    open(boardIssue('A-1', 'Backlog'));
    fireEvent.click(await screen.findByText('Assign to agent'));
    await waitFor(() => expect(sent('POST').some((c) => c.url.endsWith('/refresh'))).toBe(true));
    expect(sent('PATCH')[0]).toMatchObject({
      url: '/api/v1/projects/p1/issues/A-1/state',
      body: { stateId: 'Todo' },
    });
  });

  it('turns a reviewer on from the diagram', async () => {
    open();
    const toggle = await screen.findByTestId('agent-switch-qa');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    await waitFor(() => expect(sent('PATCH')).toHaveLength(1));
    expect(sent('PATCH')[0]).toMatchObject({
      url: '/api/v1/projects/p1/pipeline',
      body: { agents: { qa: { enabled: true } } },
    });
    // The implementer cannot be turned off.
    expect(screen.queryByTestId('agent-switch-implementer')).toBeNull();
  });

  it('shows only the tickets that wait for the user, or match the search', async () => {
    open(boardIssue('A-1', 'Backlog'), boardIssue('A-2', 'Review'));
    fireEvent.click(await screen.findByTestId('only-you'));
    await waitFor(() => expect(screen.queryByText('Title of A-1')).toBeNull());
    expect(screen.getByText('Title of A-2')).toBeTruthy();
    fireEvent.click(screen.getByTestId('only-you'));
    fireEvent.input(screen.getByTestId('board-search'), { target: { value: 'a-1' } });
    await waitFor(() => expect(screen.queryByText('Title of A-2')).toBeNull());
    expect(screen.getByText('Title of A-1')).toBeTruthy();
  });

  it('opens views and dialogs from the keyboard, but not while typing', async () => {
    open();
    const search = await screen.findByTestId('board-search');
    fireEvent.keyDown(search, { key: 'n' });
    expect(screen.queryByTestId('create-modal')).toBeNull();
    fireEvent.keyDown(document.body, { key: 'n' });
    expect(await screen.findByTestId('create-modal')).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('create-modal')).toBeNull());
    fireEvent.keyDown(document.body, { key: '2' });
    expect(await screen.findByTestId('set-check_command')).toBeTruthy();
  });
});
