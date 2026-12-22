/**
 * The per-project half of the multi-project dashboard contract: everything the dashboard can ask of
 * ONE open project. Every method is bound to a single `ProjectRuntime` — so N of these coexist and
 * each one can only ever touch its own tracker/config/workspace/dev-server.
 *
 * Project CRUD, settings, usage limits and the event bus live on `DashboardHost` instead.
 */

import type { AgentEvent } from '@symphony/agent-backends';
import type {
  FactoryDetail,
  FactoryRun,
  IssuePlan,
  OrderRun,
  PipelineOverview,
  PlanTextAnchor,
} from '@symphony/shared';
import {
  supportsActivity,
  supportsBoard,
  supportsIssueCreation,
  supportsIssueRemoval,
  supportsIssueWriter,
  supportsOrderStore,
  supportsPlanStore,
  type BoardReader,
  type IssuePatch,
  type LabelInfo,
  type Tracker,
} from '@symphony/tracker';
import type { FactoryAction, FactoryResult, StartFactoryInput } from '../factory/controller.js';
import type { DevServerStatus } from '../dev-server/manager.js';
import type { PreviewResult } from '../pipeline/previews.js';
import type { ProjectRuntime } from '../host/project-runtime.js';
import type {
  OrchestratorSnapshot,
  RuntimeInfo,
  SessionInfo,
} from '../orchestrator/orchestrator.js';
import {
  expandHome,
  issueUsage,
  sortBoardColumn,
  statusOf,
  toBoardIssue,
  worktreePathFor,
} from './shared.js';
import type {
  BoardData,
  BoardIssueDTO,
  BoardStateDTO,
  CreateTicketFile,
  CreateTicketInput,
  IssueDetailDTO,
  IssueEditInput,
  ProjectActivity,
  ProjectCapabilities,
} from './types.js';

/** Everything the dashboard can do to ONE open project. */
export interface ProjectSource {
  readonly projectId: string;
  // ---- run state ----
  snapshot(): OrchestratorSnapshot;
  runtimeInfo(): RuntimeInfo;
  requestRefresh(): Promise<{ coalesced: boolean }>;
  findIssue(identifier: string): unknown;
  capabilities(): ProjectCapabilities;
  /** Live counters for the activity badge. Snapshot-only — never touches the tracker. */
  activity(): ProjectActivity;
  // ---- board ----
  getBoard(): Promise<BoardData>;
  getIssueDetail(id: string): Promise<IssueDetailDTO | null>;
  listStates(): Promise<BoardStateDTO[]>;
  listLabels(): Promise<LabelInfo[]>;
  createTicket(input: CreateTicketInput): Promise<{ id: string; identifier: string }>;
  moveIssue(issueId: string, stateId: string): Promise<void>;
  updateIssue(issueId: string, edit: IssueEditInput): Promise<void>;
  addComment(issueId: string, body: string): Promise<void>;
  /** Permanently delete an issue (refused while it has a running agent). */
  deleteIssue(issueId: string): Promise<{ deleted: boolean }>;
  addAttachment(issueId: string, file: CreateTicketFile): Promise<{ url: string; title: string }>;
  removeAttachment(issueId: string, url: string): Promise<{ removed: boolean }>;
  // ---- sessions ----
  listSessions(): SessionInfo[];
  terminate(issueId: string): Promise<{ terminated: boolean }>;
  terminateAll(): Promise<{ terminated: number }>;
  unblock(issueId: string): Promise<{ unblocked: boolean }>;
  subscribeLogs(issueId: string, cb: (ev: AgentEvent) => void): () => void;
  // ---- plan mode ----
  getPlan(issueId: string): Promise<IssuePlan | null>;
  startPlan(
    issueId: string,
    customInstructions?: string,
  ): Promise<{ started: boolean; reason?: string }>;
  answerPlanQuestion(
    issueId: string,
    askId: string,
    answers: Record<string, string | string[]>,
  ): Promise<{ ok: boolean; reason?: string }>;
  revisePlan(issueId: string): Promise<{ ok: boolean; reason?: string }>;
  editPlan(issueId: string, markdown: string): Promise<{ ok: boolean; reason?: string }>;
  addPlanComment(issueId: string, anchor: PlanTextAnchor, body: string): Promise<{ id: string }>;
  resolvePlanComment(
    issueId: string,
    commentId: string,
    resolved: boolean,
  ): Promise<{ ok: boolean }>;
  approvePlan(issueId: string): Promise<{ approved: boolean; reason?: string }>;
  cancelPlan(issueId: string): Promise<{ cancelled: boolean }>;
  // ---- sequence (order) mode ----
  startOrder(
    ticketIds: string[],
    customInstructions?: string,
  ): Promise<{ started: boolean; runId?: string; reason?: string }>;
  getOrder(runId: string): Promise<OrderRun | null>;
  listOrders(): Promise<OrderRun[]>;
  answerOrderQuestion(
    runId: string,
    askId: string,
    answers: Record<string, string | string[]>,
  ): Promise<{ ok: boolean; reason?: string }>;
  reRunOrder(runId: string, customInstructions?: string): Promise<{ ok: boolean; reason?: string }>;
  approveOrder(
    runId: string,
    finalOrder?: string[],
    release?: boolean,
  ): Promise<{
    approved: boolean;
    reason?: string;
    applied?: number;
    skipped?: string[];
    released?: boolean;
  }>;
  cancelOrder(runId: string): Promise<{ cancelled: boolean }>;
  // ---- pipeline (checks and reviews) ----
  pipeline(): Promise<PipelineOverview>;
  /** Start the application from a ticket's workspace. */
  startPreview(issueId: string): Promise<PreviewResult>;
  stopPreview(issueId: string): Promise<{ stopped: boolean }>;
  // ---- factory (specification → verified code) ----
  listFactories(): Promise<FactoryRun[]>;
  getFactory(runId: string): Promise<FactoryDetail | null>;
  startFactory(input: StartFactoryInput): Promise<FactoryResult>;
  factoryAction(runId: string, action: FactoryAction): Promise<FactoryResult>;
  // ---- dev server ----
  /**
   * Current state of this project's dev-server process. READ-ONLY here: start/stop live on
   * `DashboardHost` so a mutation can emit a `dev_server_changed` event on the host bus.
   */
  devServerStatus(): DevServerStatus;
}

/** Whether this project has a dev-server `start` command configured (registry entry). */
export function devServerConfigured(runtime: ProjectRuntime): boolean {
  return !!devServerContext(runtime);
}

/**
 * This project's dev-server config plus the cwd/env to launch it in, or null when it has none.
 * Reads the LIVE composed config (so a hot-reloaded registry entry is picked up) and falls back to
 * the open-time entry.
 */
export function devServerContext(
  runtime: ProjectRuntime,
): { start: string; stop?: string; url?: string; cwd: string; env: Record<string, string> } | null {
  const cfg = runtime.config();
  const entry = cfg.projects.find((p) => p.project_id === runtime.projectId) ?? runtime.entry();
  const dev = entry.dev_server;
  if (!dev?.start) return null;
  // Run in the live workspace repo (resolved absolute for this project); fall back to the registry.
  const cwd = cfg.workspace.repo ?? expandHome(entry.repo) ?? process.cwd();
  return {
    start: dev.start,
    ...(dev.stop !== undefined ? { stop: dev.stop } : {}),
    ...(dev.url !== undefined ? { url: dev.url } : {}),
    cwd,
    env: entry.env ?? {},
  };
}

export function buildProjectSource(runtime: ProjectRuntime): ProjectSource {
  const orchestrator = runtime.orchestrator;
  const tracker = (): Tracker => runtime.tracker();

  function boardReader(): Tracker & BoardReader {
    const t = tracker();
    if (!supportsBoard(t)) throw new Error('tracker does not support board reads');
    return t;
  }

  return {
    projectId: runtime.projectId,

    snapshot: () => orchestrator.snapshot(),
    runtimeInfo: () => orchestrator.runtimeInfo(),
    requestRefresh: () => orchestrator.requestRefresh(),
    findIssue: (identifier) => orchestrator.findIssue(identifier),

    capabilities(): ProjectCapabilities {
      const t = tracker();
      const cfg = runtime.config();
      return {
        open: runtime.status === 'running' || runtime.status === 'draining',
        board: supportsBoard(t),
        write: supportsIssueWriter(t) && supportsIssueCreation(t),
        order: cfg.order.enabled && cfg.agent.backend === 'claude-sdk' && supportsOrderStore(t),
        dev_server: !!runtime.devServer() && devServerConfigured(runtime),
        factory: orchestrator.factory.unavailable() === null,
        plan: cfg.agent.backend === 'claude-sdk' && supportsPlanStore(t),
      };
    },

    activity(): ProjectActivity {
      const snap = orchestrator.snapshot();
      return {
        project_id: runtime.projectId,
        open: runtime.status === 'running' || runtime.status === 'draining',
        status: runtime.status,
        last_error: runtime.lastError,
        running: snap.counts.running,
        blocked: snap.counts.blocked,
        retrying: snap.counts.retrying,
        paused: snap.counts.paused,
        merge_failures: snap.merge_failures.length,
        plan_running: orchestrator.planRunCount(),
        order_running: orchestrator.orderRunCount(),
        factory_running: orchestrator.stages.count(),
        dev_server_running: runtime.devServer()?.isRunning() ?? false,
        running_issues: snap.running.map((r) => ({
          issue_id: r.issue_id,
          identifier: r.issue_identifier,
          started_at: r.started_at,
        })),
      };
    },

    // ---- board ----

    async listStates(): Promise<BoardStateDTO[]> {
      return boardReader().listWorkflowStates();
    },

    async listLabels(): Promise<LabelInfo[]> {
      return boardReader().listLabels();
    },

    async getBoard(): Promise<BoardData> {
      const t = boardReader();
      const [issues, states] = await Promise.all([t.fetchAllIssues(), t.listWorkflowStates()]);
      const snap = orchestrator.snapshot();
      const columns: Record<string, BoardIssueDTO[]> = {};
      for (const s of states) columns[s.name] = [];
      for (const i of issues) (columns[i.state] ??= []).push(toBoardIssue(i, snap));
      for (const list of Object.values(columns)) sortBoardColumn(list);
      return { states, columns };
    },

    async getIssueDetail(id: string): Promise<IssueDetailDTO | null> {
      const t = boardReader();
      const issue = (await t.fetchAllIssues()).find((i) => i.id === id);
      if (!issue) return null;
      const [activity, comments] = supportsActivity(t)
        ? await Promise.all([t.fetchActivity(id), t.fetchComments(id)])
        : [[], []];
      const snap = orchestrator.snapshot();
      return {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        state: issue.state,
        priority: issue.priority,
        type: issue.type ?? null,
        rank: issue.rank ?? null,
        blocked_by: issue.blockedBy.map((b) => b.identifier),
        labels: issue.labels,
        url: issue.url,
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
        status: statusOf(issue.id, snap),
        activity,
        comments,
        attachments: issue.attachments ?? [],
        model: issue.model ?? null,
        effort: issue.effort ?? null,
        complexity: issue.complexity ?? null,
        usage: issueUsage(issue, snap),
        worktree_path: worktreePathFor(runtime.config(), issue.identifier),
        plan: issue.plan ?? null,
        held: issue.held?.reason ?? null,
        pipeline: issue.pipeline ?? null,
        preview_url: orchestrator.pipeline.previews.url(id),
      };
    },

    async createTicket(input: CreateTicketInput): Promise<{ id: string; identifier: string }> {
      const t = tracker();
      if (!supportsIssueCreation(t)) throw new Error('tracker does not support issue creation');
      const attachments: Array<{ url: string; title: string }> = [];
      if (input.files?.length) {
        if (!supportsIssueWriter(t)) throw new Error('tracker does not support file upload');
        for (const f of input.files) {
          const { assetUrl } = await t.uploadFile(f);
          attachments.push({ url: assetUrl, title: f.filename });
        }
      }
      const issue = await t.createIssue({
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.stateId !== undefined ? { stateId: input.stateId } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.complexity !== undefined ? { complexity: input.complexity } : {}),
        ...(attachments.length ? { attachments } : {}),
      });
      // Proper attachment records in addition to the embedded markdown.
      if (supportsIssueWriter(t)) {
        for (const a of attachments) await t.attachToIssue(issue.id, a.url, a.title);
      }
      return { id: issue.id, identifier: issue.identifier };
    },

    async moveIssue(issueId: string, stateId: string): Promise<void> {
      const t = tracker();
      if (!supportsIssueWriter(t)) throw new Error('tracker does not support state changes');
      await t.updateIssueState(issueId, stateId);
      orchestrator.resume(issueId);
      // If the operator moved an untracked ticket to a terminal state (e.g. Accept → Done on a
      // parked review ticket), integrate + clean up — reconcile only sees tracked issues.
      await orchestrator.onExternalMove(issueId);
    },

    async updateIssue(issueId: string, edit: IssueEditInput): Promise<void> {
      const t = tracker();
      if (!supportsIssueWriter(t)) throw new Error('tracker does not support edits');
      const patch: IssuePatch = {};
      if (edit.title !== undefined) patch.title = edit.title;
      if (edit.description !== undefined) patch.description = edit.description;
      if (edit.priority !== undefined) patch.priority = edit.priority;
      if (edit.type !== undefined) patch.type = edit.type;
      if (edit.labels !== undefined) {
        // Resolve operator-supplied label names to ids; keep unknown names as-is so new labels
        // persist — the file/memory stores use the label name as its id.
        const infos = supportsBoard(t) ? await t.listLabels() : [];
        const byName = new Map(infos.map((l) => [l.name.toLowerCase(), l.id]));
        patch.labelIds = edit.labels.map((n) => byName.get(n.toLowerCase()) ?? n);
      }
      if (edit.model !== undefined) patch.model = edit.model;
      if (edit.effort !== undefined) patch.effort = edit.effort;
      if (edit.complexity !== undefined) patch.complexity = edit.complexity;
      await t.updateIssue(issueId, patch);
    },

    async addComment(issueId: string, body: string): Promise<void> {
      const t = tracker();
      if (!supportsIssueWriter(t)) throw new Error('tracker does not support comments');
      await t.addComment(issueId, body);
    },

    async deleteIssue(issueId: string): Promise<{ deleted: boolean }> {
      const t = tracker();
      if (!supportsIssueRemoval(t)) throw new Error('tracker does not support deletion');
      // Don't delete a ticket with a live agent — the operator must terminate it first.
      if (orchestrator.snapshot().running.some((r) => r.issue_id === issueId))
        throw new Error('cannot delete a running issue; terminate the agent first');
      await orchestrator.pipeline.drop(issueId);
      await t.deleteIssue(issueId);
      return { deleted: true };
    },

    async addAttachment(
      issueId: string,
      file: CreateTicketFile,
    ): Promise<{ url: string; title: string }> {
      const t = tracker();
      if (!supportsIssueWriter(t)) throw new Error('tracker does not support attachments');
      const { assetUrl } = await t.uploadFile(file);
      await t.attachToIssue(issueId, assetUrl, file.filename, {
        size: file.data.length,
        contentType: file.contentType,
      });
      return { url: assetUrl, title: file.filename };
    },

    async removeAttachment(issueId: string, url: string): Promise<{ removed: boolean }> {
      const t = tracker();
      if (!supportsIssueRemoval(t)) throw new Error('tracker does not support attachment removal');
      await t.detachFromIssue(issueId, url);
      return { removed: true };
    },

    // ---- sessions ----
    listSessions: () => orchestrator.listSessions(),
    terminate: (id) => orchestrator.terminate(id),
    terminateAll: () => orchestrator.terminateAll(),
    unblock: (id) => orchestrator.unblock(id),
    subscribeLogs: (id, cb) => orchestrator.subscribeLogs(id, cb),

    // ---- plan mode ----
    getPlan: (id) => orchestrator.getPlan(id),
    startPlan: (id, customInstructions) => orchestrator.startPlan(id, customInstructions),
    answerPlanQuestion: (id, askId, answers) => orchestrator.answerPlanQuestion(id, askId, answers),
    revisePlan: (id) => orchestrator.revisePlan(id),
    editPlan: (id, markdown) => orchestrator.editPlan(id, markdown),
    addPlanComment: (id, anchor, body) => orchestrator.addPlanComment(id, anchor, body),
    resolvePlanComment: (id, commentId, resolved) =>
      orchestrator.resolvePlanComment(id, commentId, resolved),
    approvePlan: (id) => orchestrator.approvePlan(id),
    cancelPlan: (id) => orchestrator.cancelPlan(id),

    // ---- sequence (order) mode ----
    startOrder: (ids, customInstructions) => orchestrator.startOrder(ids, customInstructions),
    getOrder: (runId) => orchestrator.getOrder(runId),
    listOrders: () => orchestrator.listOrders(),
    answerOrderQuestion: (runId, askId, answers) =>
      orchestrator.answerOrderQuestion(runId, askId, answers),
    reRunOrder: (runId, customInstructions) => orchestrator.reRunOrder(runId, customInstructions),
    approveOrder: (runId, finalOrder, release) =>
      orchestrator.approveOrder(runId, finalOrder, release),
    cancelOrder: (runId) => orchestrator.cancelOrder(runId),

    // ---- pipeline ----
    pipeline: () => orchestrator.pipeline.overview(),
    startPreview: (id) => orchestrator.pipeline.startPreview(id),
    async stopPreview(id) {
      return { stopped: await orchestrator.pipeline.previews.stop(id) };
    },

    // ---- factory ----
    listFactories: () => orchestrator.factory.runsForDisplay(),
    getFactory: (runId) => orchestrator.factory.detail(runId),
    startFactory: (input) => orchestrator.factory.start(input),
    factoryAction: (runId, action) => orchestrator.factory[action](runId),

    // ---- dev server ----
    devServerStatus(): DevServerStatus {
      const dev = runtime.devServer();
      if (!dev) return { configured: false, running: false };
      return dev.status(devServerConfigured(runtime));
    },
  };
}
