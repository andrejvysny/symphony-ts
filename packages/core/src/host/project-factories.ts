import type { CodingAgentBackend, McpConfig } from '@symphony/agent-backends';
import { FileTracker, makeFileSemanticTools, type Tracker } from '@symphony/tracker';
import type { SymphonyConfig } from '../config/resolve.js';
import type { ProjectEntry, TrackerConfig } from '../config/schema.js';
import { DevServerManager } from '../dev-server/manager.js';
import type { Logger } from '../observability/logger.js';
import { buildBackend, buildMcpConfig, buildTracker, buildWorkspaceManager } from '../runtime.js';
import { startTrackerBridge } from '../tracker-bridge.js';
import { WorkflowStore } from '../workflow/store.js';
import type { IWorkspaceManager } from '../workspace/manager.js';
import { projectWorkflowPath } from './project-compose.js';
import { projectTrackerSocketPath } from './project-paths.js';

/** The per-project tracker-bridge endpoint, as much of it as the host needs. */
export interface ProjectBridge {
  close(): Promise<void>;
  socketPath: string;
}

/** What a factory needs to build one project's dependency. `config` is the composed project config. */
export interface ProjectScope {
  projectId: string;
  entry: ProjectEntry;
  config: SymphonyConfig;
  /** The runtime's live tracker — a closure, because the bridge resolves tools per REQUEST. */
  currentTracker: () => Tracker;
}

/** Injectable construction of everything one open project owns (tests substitute all of it). */
export interface ProjectFactories {
  tracker(scope: ProjectScope): Tracker;
  backend(config: SymphonyConfig): CodingAgentBackend;
  workspaceManager(scope: ProjectScope): IWorkspaceManager;
  mcpConfig(scope: ProjectScope): McpConfig | undefined;
  bridge(scope: ProjectScope): Promise<ProjectBridge | undefined>;
  devServer(scope: ProjectScope): DevServerManager | undefined;
  /**
   * The project's own WORKFLOW.md store (unloaded — the host loads + starts it). Called with a
   * PRELIMINARY scope whose config was composed without the project layer, since resolving the repo
   * path is what tells us where that file lives.
   */
  projectStore(scope: ProjectScope): WorkflowStore | undefined;
}

export interface DefaultFactoryDeps {
  logger: Logger;
  /** The project's LIVE tracker config once it is open, so a hot reload reaches the agent tools. */
  liveTrackerConfig(projectId: string): TrackerConfig | undefined;
}

/** One socket per PROJECT (not per data_root), so a CLI agent can only reach its own tracker. */
export function projectSocketPath(scope: ProjectScope): string {
  return projectTrackerSocketPath(scope.config.tracker.data_root ?? '', scope.projectId);
}

/** The production wiring: one tracker/workspace/bridge/MCP config per project, on per-project paths. */
export function defaultProjectFactories(deps: DefaultFactoryDeps): ProjectFactories {
  return {
    tracker: (scope) => buildTracker(scope.config),
    backend: (config) => buildBackend(config),
    workspaceManager: (scope) =>
      buildWorkspaceManager(scope.config, deps.logger.child({ project_id: scope.projectId })),
    mcpConfig: (scope) =>
      buildMcpConfig(scope.config, { trackerSocketPath: projectSocketPath(scope) }),
    bridge: (scope) => startProjectBridge(scope, deps),
    devServer: () => new DevServerManager(),
    projectStore: (scope) => {
      const file = projectWorkflowPath(
        scope.entry,
        scope.config.workspace.repo,
        scope.config.project_workflow_filename,
      );
      if (file === null) return undefined;
      return new WorkflowStore(file, {
        logger: deps.logger.child({ project_id: scope.projectId }),
        allowMissing: true,
      });
    },
  };
}

/**
 * Start this project's loopback bridge. Only the file tracker needs one — the in-process SDK backend
 * calls the same executors directly, and memory/null trackers have nothing to share.
 */
async function startProjectBridge(
  scope: ProjectScope,
  deps: DefaultFactoryDeps,
): Promise<ProjectBridge | undefined> {
  if (scope.config.tracker.kind !== 'file' || !scope.config.tracker.project_id) return undefined;
  const bridge = await startTrackerBridge({
    socketPath: projectSocketPath(scope),
    resolveTools: () => {
      const tracker = scope.currentTracker();
      if (!(tracker instanceof FileTracker))
        throw new Error('tracker bridge requires a file tracker');
      // Follow the project's LIVE config so a hot reload of the state names reaches the agent.
      const t = deps.liveTrackerConfig(scope.projectId) ?? scope.config.tracker;
      return makeFileSemanticTools(tracker, [...new Set([...t.active_states, t.review_state])]);
    },
  });
  deps.logger.info(
    { project_id: scope.projectId, socket: bridge.socketPath },
    'tracker bridge listening',
  );
  return bridge;
}
