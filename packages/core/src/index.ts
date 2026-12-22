// Re-export the plan-mode types so the dashboard (which only depends on @symphony/core) can use them.
export type {
  IssuePlan,
  PlanStatus,
  PlanQuestion,
  PlanQuestionOption,
  PlanAsk,
  PlanComment,
  PlanTextAnchor,
} from '@symphony/shared';

export {
  FACTORY_ACTIVE_STATUSES,
  type FactoryDetail,
  type FactoryRun,
  type FactoryStatus,
} from '@symphony/shared';
export type {
  IssuePipeline,
  LiveStage,
  PipelineAgentInfo,
  PipelineMetrics,
  PipelineOverview,
  StageRecord,
  StageStatus,
} from '@symphony/shared';
export type { PreviewResult } from './pipeline/previews.js';
export type { FactoryAction, FactoryResult, StartFactoryInput } from './factory/controller.js';

// config
export {
  configSchema,
  DEFAULT_ACTIVE_STATES,
  DEFAULT_TERMINAL_STATES,
  type ParsedConfig,
  type TrackerConfig,
  type ProjectEntry,
  type AgentConfig,
  type WorkspaceConfig,
  type HooksConfig,
  type ServerConfig,
  type DevServerConfig,
} from './config/schema.js';
export {
  parseConfig,
  resolveConfig,
  normalizeRawConfig,
  isRemoteRepo,
  type SymphonyConfig,
} from './config/resolve.js';
export { resolveAgentEnv } from './config/agent-env.js';
export { dispatchPreflight, type PreflightResult } from './config/validate.js';
export { loadConfig, type LoadedConfig } from './config/load.js';
export { WORKFLOW_TEMPLATE } from './config/workflow-template.js';

// workflow
export { loadWorkflowFile, parseWorkflowFile, type LoadedWorkflow } from './workflow/loader.js';
export {
  WorkflowStore,
  type WorkflowSnapshot,
  type RawFrontMatter,
  type ConfigMutator,
} from './workflow/store.js';

// dev-server
export {
  DevServerManager,
  defaultDevServerSpawner,
  type DevServerStatus,
  type DevServerConfigInput,
  type DevServerSpawner,
  type DevProcessHandle,
} from './dev-server/manager.js';

// prompt
export { PromptBuilder, type PromptContext, type PromptBuilderOptions } from './prompt/builder.js';
export {
  buildAgentSystemPrompt,
  DEFAULT_AGENT_SYSTEM_PROMPT,
  DEFAULT_PROMPT_STATE_NAMES,
  type PromptStateNames,
} from './prompt/system-prompt.js';

// workspace
export { WorkspaceManager, type Workspace, type IWorkspaceManager } from './workspace/manager.js';
export {
  sanitizeIdentifier,
  canonicalize,
  assertUnderRoot,
  assertCwdIsWorkspace,
} from './workspace/path-safety.js';
export { runHook, type HookName, type HookOutcome } from './workspace/hooks.js';
export {
  ensureSharedClone,
  addWorktree,
  removeWorktree,
  type SharedRepo,
} from './workspace/git-worktree.js';

// host (the supervisor layer: N open projects in one process + the shared concurrency budget)
export {
  SlotPool,
  createSlotBudget,
  projectPaths,
  projectTrackerSocketPath,
  sanitizeProjectKey,
  absolutizeRawPaths,
  composeProjectConfig,
  mergeRaw,
  PROJECT_LAYER_DENYLIST,
  canonicalRepoPath,
  ProjectComposer,
  projectWorkflowPath,
  defaultProjectFactories,
  projectSocketPath,
  setProjectOpen,
  summarizeProjects,
  sweepStaleSockets,
  ProjectRuntime,
  ProjectHost,
  ProjectHostError,
  type SlotBudget,
  type SlotKind,
  type SlotLease,
  type SlotMember,
  type SlotPoolStats,
  type ProjectPaths,
  type ComposedProjectConfig,
  type ComposeInput,
  type ProjectRuntimeDeps,
  type ProjectStatus,
  type LifecycleEvent,
  type DefaultFactoryDeps,
  type ProjectBridge,
  type ProjectFactories,
  type ProjectHostDeps,
  type ProjectScope,
  type ProjectSummary,
  type SummarySources,
} from './host/index.js';
export { migrateOpenState, type OpenStateMigration } from './config/migrate-open-state.js';
export {
  migrateLegacyWorkflow,
  type LegacyWorkflowMigration,
  type MigrateLegacyWorkflowOptions,
} from './config/migrate-legacy-workflow.js';

// orchestrator
export {
  Orchestrator,
  lastActionLabel,
  latestTodos,
  type OrchestratorDeps,
  type OrchestratorSnapshot,
  type SessionInfo,
  type TodoItem,
  type RuntimeInfo,
} from './orchestrator/orchestrator.js';
export {
  runWorker,
  type WorkerOutcome,
  type WorkerDeps,
  type WorkerContext,
} from './orchestrator/worker.js';
export { sortForDispatch, retryDelay, blockedByNonTerminal } from './orchestrator/dispatch.js';
export {
  integrateUsage,
  emptyTokenState,
  type TokenState,
  type TokenDelta,
} from './orchestrator/token-accounting.js';
export type { Totals } from './orchestrator/state.js';

// observability
export { type Logger, type LogFields, noopLogger } from './observability/logger.js';
export { createLogger } from './observability/pino-logger.js';

// runtime factories
export {
  buildTracker,
  buildBackend,
  buildWorkspaceManager,
  buildMcpConfig,
  fileTrackerOptions,
  hasActiveProject,
  trackerSocketPath,
} from './runtime.js';

// tracker bridge (CLI agents → orchestrator single-writer)
export { startTrackerBridge, type TrackerBridge } from './tracker-bridge.js';
export { acquireInstanceLock, type InstanceLock } from './lock.js';

// dashboard contract (multi-project: one DashboardHost + one ProjectSource per open project)
export {
  buildProjectSource,
  buildDashboardHost,
  devServerConfigured,
  devServerContext,
  UsageLimitsCache,
  defaultUsageLimitsFetcher,
  USAGE_LIMITS_TTL_MS,
  DEFAULT_ACCOUNT_KEY,
  projectRow,
  settingsDTO,
  settingsMutator,
  toBoardIssue,
  issueUsage,
  worktreePathFor,
  devServerDTO,
  uploadPath,
  mintProjectKey,
  type ProjectSource,
  type DashboardHost,
  type DashboardHostOptions,
  type ProjectOpsDeps,
  type ProjectCapabilities,
  type HostCapabilities,
  type ProjectActivity,
  type ActivityDTO,
  type DashboardEvent,
  type MultiProjectDTO,
  type ProjectsListDTO,
  type ProjectDevServerDTO,
  type UsageLimitsFetcher,
  type UsageLimitsCacheOptions,
  // wire DTOs (single definition lives in dashboard/types.ts)
  type BoardData,
  type BoardStateDTO,
  type BoardIssueDTO,
  type BoardPipelineDTO,
  type IssueStatus,
  type IssueDetailDTO,
  type IssueActivityDTO,
  type IssueCommentDTO,
  type CreateTicketInput,
  type CreateTicketFile,
  type IssueEditInput,
  type CreateProjectInput,
  type UpdateProjectInput,
  type SettingsDTO,
  type SettingsPatch,
  type SettingsAgentPatch,
} from './dashboard/index.js';
