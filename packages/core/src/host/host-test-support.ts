import path from 'node:path';
import type {
  AgentEvent,
  CodingAgentBackend,
  RunOptions,
  RunResult,
} from '@symphony/agent-backends';
import type { NormalizedIssue } from '@symphony/shared';
import { MemoryTracker } from '@symphony/tracker';
import { FakeWorkspaceManager, MockBackend } from '../test-support.js';
import type { IWorkspaceManager } from '../workspace/manager.js';
import { WorkflowStore } from '../workflow/store.js';
import { sanitizeProjectKey } from './project-paths.js';
import type { ProjectFactories } from './project-factories.js';
import { ProjectHost } from './project-host.js';

/**
 * Fixtures for the multi-project host tests: a real {@link WorkflowStore} over a temp WORKFLOW.md
 * plus fully injected per-project factories (memory tracker, scripted backend, fake workspace, no
 * bridge / dev server / project workflow file), so nothing touches git, sockets or the agent CLI.
 */

/** A backend whose single turn blocks until released, with per-run bookkeeping the tests assert on. */
export class GateBackend implements CodingAgentBackend {
  readonly kind = 'gated';
  /** Runs currently parked on the gate. */
  running = 0;
  /** Runs started since construction (fairness: "this project eventually ran"). */
  starts = 0;
  private releasers: Array<() => void> = [];

  /** `withToolUse` makes each run report a side effect, which is what gates warm-resume checkpoints. */
  constructor(private readonly withToolUse = false) {}

  releaseAll(): void {
    const pending = this.releasers;
    this.releasers = [];
    for (const release of pending) release();
  }

  async *run(opts: RunOptions): AsyncGenerator<AgentEvent, RunResult, void> {
    const at = new Date(0).toISOString();
    this.starts += 1;
    this.running += 1;
    const sessionId = `sess-${this.starts}`;
    yield { type: 'session_started', sessionId, at };
    if (this.withToolUse) {
      yield { type: 'tool_use', toolName: 'Edit', toolUseId: 't1', input: {}, at };
      yield { type: 'tool_result', toolUseId: 't1', isError: false, content: 'ok', at };
    }
    try {
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) return resolve();
        opts.signal?.addEventListener('abort', () => resolve(), { once: true });
        this.releasers.push(resolve);
      });
    } finally {
      this.running -= 1;
    }
    const result: RunResult = {
      status: 'success',
      sessionId,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    yield { type: 'turn_completed', at };
    yield { type: 'result', result, at };
    return result;
  }
}

/** Hands out FROZEN candidates so the orchestrator's in-place state write on pickup throws — the
 *  cheapest genuinely-escaping failure inside the poll cycle (see `slot-pool-wiring.test.ts`). */
export class FrozenCandidateTracker extends MemoryTracker {
  override async fetchCandidateIssues(): Promise<NormalizedIssue[]> {
    const issues = await super.fetchCandidateIssues();
    for (const issue of issues) Object.freeze(issue);
    return issues;
  }
}

export interface ProjectSpec {
  id: string;
  repo?: string;
  open?: boolean;
  workspaceMode?: 'single_dir' | 'worktree';
  /** Per-project Claude account (`CLAUDE_CONFIG_DIR`) — the usage-limits cache key. */
  configDir?: string;
}

export interface WorkflowOptions {
  implCap?: number;
  planCap?: number;
  mode?: 'single_dir' | 'worktree';
  /** Writes the pre-multi-project `tracker.project_id`, to exercise the open-state migration. */
  legacyProjectId?: string;
  /**
   * `file` turns on the registry paths that require a file store (project scaffolding, on-disk
   * project keys, uploads). The per-project tracker is still the injected MemoryTracker.
   */
  trackerKind?: 'memory' | 'file';
}

/** The host's global WORKFLOW.md. `agent.command: node` keeps the startup binary probe deterministic. */
export function workflowMd(dir: string, specs: ProjectSpec[], opts: WorkflowOptions = {}): string {
  const lines = [
    '---',
    'tracker:',
    `  kind: ${opts.trackerKind ?? 'memory'}`,
    ...(opts.legacyProjectId !== undefined ? [`  project_id: ${opts.legacyProjectId}`] : []),
    `  data_root: ${path.join(dir, 'store')}`,
    '  active_states:',
    '    - Todo',
    '    - In Progress',
    '  terminal_states:',
    '    - Done',
    'polling:',
    '  interval_ms: 50',
    `logs_root: ${path.join(dir, 'logs')}`,
    'workspace:',
    `  mode: ${opts.mode ?? 'worktree'}`,
    `  root: ${path.join(dir, 'ws')}`,
    'agent:',
    '  command: node',
    `  max_concurrent_agents: ${opts.implCap ?? 4}`,
    `  max_concurrent_plans: ${opts.planCap ?? 2}`,
    '  max_turns: 1',
    '  max_continuations: 50',
    '  stall_timeout_ms: 0',
    '  persist_run_log: false',
    // An empty `projects:` key parses as YAML null, which the schema rejects — omit it instead.
    ...(specs.length > 0 ? ['projects:'] : []),
  ];
  for (const spec of specs) {
    lines.push(`  - name: ${spec.id}`);
    lines.push(`    project_id: ${spec.id}`);
    lines.push(`    repo: ${spec.repo ?? path.join(dir, `repo-${sanitizeProjectKey(spec.id)}`)}`);
    lines.push(`    open: ${spec.open ?? true}`);
    if (spec.workspaceMode !== undefined) lines.push(`    workspace_mode: ${spec.workspaceMode}`);
    if (spec.configDir !== undefined) lines.push(`    config_dir: ${spec.configDir}`);
  }
  lines.push('---', 'do {{ issue.identifier }}');
  return `${lines.join('\n')}\n`;
}

export interface HostFixture {
  store: WorkflowStore;
  host: ProjectHost;
  trackers: Map<string, MemoryTracker>;
  backends: Map<string, CodingAgentBackend>;
  workspaces: Map<string, FakeWorkspaceManager>;
  /** Projects whose workspace factory must throw (open-failure isolation). */
  failWorkspaceFor: Set<string>;
  /** Seed one project's injected tracker/backend before `host.start()` / `host.open()`. */
  project(
    id: string,
    opts?: { issues?: NormalizedIssue[]; backend?: CodingAgentBackend; tracker?: MemoryTracker },
  ): void;
}

/** A memory tracker with the host fixture's workflow states. */
export function memoryTracker(issues: NormalizedIssue[] = []): MemoryTracker {
  return new MemoryTracker({
    issues,
    activeStates: ['Todo', 'In Progress'],
    terminalStates: ['Done'],
  });
}

export function makeHostFixture(file: string): HostFixture {
  const store = new WorkflowStore(file);
  const trackers = new Map<string, MemoryTracker>();
  const backends = new Map<string, CodingAgentBackend>();
  const workspaces = new Map<string, FakeWorkspaceManager>();
  const failWorkspaceFor = new Set<string>();

  const trackerFor = (id: string): MemoryTracker => {
    const existing = trackers.get(id);
    if (existing) return existing;
    const fresh = memoryTracker();
    trackers.set(id, fresh);
    return fresh;
  };

  const factories: Partial<ProjectFactories> = {
    tracker: (scope) => trackerFor(scope.projectId),
    backend: (config) => {
      const id = config.tracker.project_id ?? '';
      const existing = backends.get(id);
      if (existing) return existing;
      const fresh = new MockBackend([{ status: 'success' }]);
      backends.set(id, fresh);
      return fresh;
    },
    workspaceManager: (scope): IWorkspaceManager => {
      if (failWorkspaceFor.has(scope.projectId))
        throw new Error(`workspace init refused for ${scope.projectId}`);
      const manager = new FakeWorkspaceManager();
      workspaces.set(scope.projectId, manager);
      return manager;
    },
    mcpConfig: () => undefined,
    bridge: async () => undefined,
    devServer: () => undefined,
    projectStore: () => undefined,
  };

  const host = new ProjectHost({ globalStore: store, factories });
  return {
    store,
    host,
    trackers,
    backends,
    workspaces,
    failWorkspaceFor,
    project(id, opts) {
      // MemoryTracker takes its issue set at construction, so seeding replaces the tracker.
      if (opts?.tracker) trackers.set(id, opts.tracker);
      else if (opts?.issues) trackers.set(id, memoryTracker(opts.issues));
      else trackerFor(id);
      if (opts?.backend) backends.set(id, opts.backend);
    },
  };
}

/** Wait for a condition, polling on real timers (the host is fully async + timer-driven). */
export async function until(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error('until() timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
