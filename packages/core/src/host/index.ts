/**
 * The supervisor layer: N concurrently-running projects in ONE process. `ProjectHost` owns the
 * registry + the process-global concurrency budget; each `ProjectRuntime` owns one project's
 * orchestrator and the per-project resources that must be released with it.
 */
export {
  SlotPool,
  createSlotBudget,
  type SlotBudget,
  type SlotKind,
  type SlotLease,
  type SlotMember,
  type SlotPoolStats,
} from './slot-pool.js';
export { projectPaths, projectTrackerSocketPath, sanitizeProjectKey } from './project-paths.js';
export type { ProjectPaths } from './project-paths.js';
export {
  absolutizeRawPaths,
  composeProjectConfig,
  mergeRaw,
  PROJECT_LAYER_DENYLIST,
  type ComposedProjectConfig,
  type ComposeInput,
} from './project-config.js';
export { canonicalRepoPath, ProjectComposer, projectWorkflowPath } from './project-compose.js';
export { ProjectRuntime, type ProjectRuntimeDeps, type ProjectStatus } from './project-runtime.js';
export {
  defaultProjectFactories,
  projectSocketPath,
  type DefaultFactoryDeps,
  type ProjectBridge,
  type ProjectFactories,
  type ProjectScope,
} from './project-factories.js';
export {
  setProjectOpen,
  summarizeProjects,
  sweepStaleSockets,
  type ProjectSummary,
  type SummarySources,
} from './host-registry.js';
export {
  ProjectHost,
  ProjectHostError,
  type LifecycleEvent,
  type ProjectHostDeps,
} from './project-host.js';
