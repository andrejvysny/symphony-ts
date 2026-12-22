/** The multi-project dashboard contract: one `DashboardHost` + one `ProjectSource` per open project. */

export { buildProjectSource, devServerConfigured, devServerContext } from './project-source.js';
export type { ProjectSource } from './project-source.js';
export { buildDashboardHost } from './host.js';
export type { DashboardHost, DashboardHostOptions } from './host.js';
export {
  createProject,
  listProjects,
  projectRow,
  removeProject,
  updateProject,
} from './host-projects.js';
export type { ProjectOpsDeps } from './host-projects.js';
export {
  DEFAULT_ACCOUNT_KEY,
  defaultUsageLimitsFetcher,
  USAGE_LIMITS_TTL_MS,
  UsageLimitsCache,
} from './usage-limits.js';
export type { UsageLimitsCacheOptions, UsageLimitsFetcher } from './usage-limits.js';
export {
  devServerDTO,
  expandHome,
  issueUsage,
  mintProjectKey,
  settingsDTO,
  settingsMutator,
  slugify,
  sortBoardColumn,
  statusOf,
  toBoardIssue,
  uploadPath,
  worktreePathFor,
} from './shared.js';
export type {
  ActivityDTO,
  BoardData,
  BoardIssueDTO,
  BoardPipelineDTO,
  BoardStateDTO,
  CreateProjectInput,
  CreateTicketFile,
  CreateTicketInput,
  DashboardEvent,
  HostCapabilities,
  IssueActivityDTO,
  IssueCommentDTO,
  IssueDetailDTO,
  IssueEditInput,
  IssueStatus,
  MultiProjectDTO,
  ProjectActivity,
  ProjectCapabilities,
  ProjectDevServerDTO,
  ProjectsListDTO,
  SettingsAgentPatch,
  SettingsDTO,
  SettingsPatch,
  UpdateProjectInput,
} from './types.js';
