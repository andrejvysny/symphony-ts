/**
 * DTO projection + path-safety helpers shared by the `dashboard/` contract's per-project
 * (`project-source.ts`) and host-level (`host.ts`, `host-projects.ts`) halves.
 */

import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IssuePipeline, NormalizedIssue } from '@symphony/shared';
import type { SymphonyConfig } from '../config/resolve.js';
import type { DevServerConfig } from '../config/schema.js';
import type { OrchestratorSnapshot } from '../orchestrator/orchestrator.js';
import type { ConfigMutator } from '../workflow/store.js';
import { sanitizeIdentifier } from '../workspace/path-safety.js';
import type {
  BoardIssueDTO,
  BoardPipelineDTO,
  IssueDetailDTO,
  IssueStatus,
  ProjectDevServerDTO,
  SettingsDTO,
  SettingsPatch,
} from './types.js';

/** Expand a leading `~` to an absolute path (for an "open folder" link). */
export function expandHome(p: string | null | undefined): string | null {
  if (!p) return null;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Turn a project name into a unique, path-safe project key (the on-disk directory name). */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.length > 0 ? s : 'project';
}

/** Mint a project key from `name` that collides with nothing in `taken`. */
export function mintProjectKey(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = slugify(name);
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}-${n}`;
  return key;
}

/** The issue's live agent status, derived from one orchestrator snapshot. */
export function statusOf(id: string, snap: OrchestratorSnapshot): IssueStatus {
  if (snap.running.some((r) => r.issue_id === id)) return 'running';
  if (snap.blocked.some((b) => b.issue_id === id)) return 'blocked';
  if (snap.retrying.some((r) => r.issue_id === id)) return 'retrying';
  if (snap.paused.includes(id)) return 'paused';
  return 'idle';
}

function boardPipeline(p: IssuePipeline | undefined): BoardPipelineDTO | null {
  if (!p) return null;
  const steps = new Map(
    p.records.filter((r) => r.round === p.round).map((r) => [r.step, r.status] as const),
  );
  return {
    round: p.round,
    reworks: p.reworks,
    steps: [...steps].map(([step, status]) => ({ step, status })),
    passed: p.passed === true,
    merged: p.mergedAt !== undefined,
    released: p.releasedAt !== undefined,
  };
}

export function toBoardIssue(i: NormalizedIssue, snap: OrchestratorSnapshot): BoardIssueDTO {
  return {
    id: i.id,
    identifier: i.identifier,
    title: i.title,
    state: i.state,
    priority: i.priority,
    type: i.type ?? null,
    rank: i.rank ?? null,
    blocked_by: i.blockedBy.map((b) => b.identifier),
    labels: i.labels,
    url: i.url,
    status: statusOf(i.id, snap),
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    plan_status: i.plan?.status ?? null,
    held: i.held?.reason ?? null,
    pipeline: boardPipeline(i.pipeline),
  };
}

/** Within a lane, ranked (sequenced) tickets come first in dispatch order, then unranked. */
export function sortBoardColumn(list: BoardIssueDTO[]): void {
  list.sort((a, b) => (a.rank ?? Number.POSITIVE_INFINITY) - (b.rank ?? Number.POSITIVE_INFINITY));
}

/** Live per-run token counts while the task runs; the persisted total otherwise; null when neither. */
export function issueUsage(
  issue: NormalizedIssue,
  snap: OrchestratorSnapshot,
): IssueDetailDTO['usage'] {
  const live = snap.running.find((r) => r.issue_id === issue.id)?.tokens;
  if (live) {
    return {
      input_tokens: live.input_tokens,
      output_tokens: live.output_tokens,
      total_tokens: live.total_tokens,
      cache_read_tokens: live.cache_read_tokens,
      cache_creation_tokens: live.cache_creation_tokens,
      cost_usd: live.cost_usd,
    };
  }
  const persisted = issue.usage;
  if (!persisted) return null;
  return {
    input_tokens: persisted.inputTokens,
    output_tokens: persisted.outputTokens,
    total_tokens: persisted.totalTokens,
    cache_read_tokens: persisted.cacheReadTokens ?? 0,
    cache_creation_tokens: persisted.cacheCreationTokens ?? 0,
    cost_usd: persisted.costUsd ?? null,
  };
}

/**
 * The issue's workspace dir when it exists on disk (for "Open in VS Code"). `single_dir`: the agent
 * works in `workspace.repo` directly. `worktree`: mirrors `WorkspaceManager.createForIssue`
 * (`<workspace.root>/<sanitized identifier>`). Null for a never-run ticket / after terminal cleanup.
 */
export function worktreePathFor(config: SymphonyConfig, identifier: string): string | null {
  const wcfg = config.workspace;
  const worktree =
    wcfg.mode === 'single_dir'
      ? (wcfg.repo ?? null)
      : path.join(wcfg.root, sanitizeIdentifier(identifier));
  return worktree && existsSync(worktree) ? worktree : null;
}

/** The registry `dev_server` block as the dashboard renders it. */
export function devServerDTO(dev: DevServerConfig | undefined | null): ProjectDevServerDTO {
  if (!dev) return null;
  return { start: dev.start, stop: dev.stop ?? null, url: dev.url ?? null };
}

/** Resolve an attachment URL (`/api/v1/uploads/<projectKey>/<rest>`) to a safe absolute file path. */
export function uploadPath(dataRoot: string, projectKey: string, rest: string): string | null {
  if (projectKey.includes('/') || projectKey.includes('\\') || projectKey.includes('..'))
    return null;
  const base = path.join(dataRoot, 'projects', projectKey, 'uploads');
  const abs = path.resolve(base, rest);
  const rel = path.relative(base, abs);
  // Contain to the uploads dir: reject traversal / absolute escapes.
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

/** The curated settings subset the settings screen renders. */
export function settingsDTO(c: SymphonyConfig): SettingsDTO {
  return {
    agent: {
      backend: c.agent.backend,
      model: c.agent.model ?? null,
      permission_mode: c.agent.permission_mode,
      max_turns: c.agent.max_turns,
      max_continuations: c.agent.max_continuations,
      max_concurrent_agents: c.agent.max_concurrent_agents,
      max_concurrent_plans: c.agent.max_concurrent_plans,
      max_retry_backoff_ms: c.agent.max_retry_backoff_ms,
      turn_timeout_ms: c.agent.turn_timeout_ms,
      stall_timeout_ms: c.agent.stall_timeout_ms,
      tmux: c.agent.tmux,
      max_budget_usd: c.agent.max_budget_usd ?? null,
      config_dir: c.agent.config_dir ?? null,
    },
    polling: { interval_ms: c.polling.interval_ms },
    workspace: {
      branch_prefix: c.workspace.branch_prefix,
      mode: c.workspace.mode,
      merge_on_accept: c.workspace.merge_on_accept,
    },
    plan: { qa_mode: c.plan.qa_mode },
  };
}

/** Raw front-matter mutation for a settings patch (validated by the store before it lands). */
export function settingsMutator(patch: SettingsPatch): ConfigMutator {
  return (raw: Record<string, unknown>): void => {
    if (patch.agent) {
      const agent = (raw['agent'] ??= {}) as Record<string, unknown>;
      for (const [k, v] of Object.entries(patch.agent)) {
        if (v === undefined) continue;
        if (v === null) delete agent[k];
        else agent[k] = v;
      }
    }
    if (patch.polling?.interval_ms !== undefined) {
      const polling = (raw['polling'] ??= {}) as Record<string, unknown>;
      polling['interval_ms'] = patch.polling.interval_ms;
    }
    if (patch.workspace) {
      const workspace = (raw['workspace'] ??= {}) as Record<string, unknown>;
      if (patch.workspace.branch_prefix !== undefined)
        workspace['branch_prefix'] = patch.workspace.branch_prefix;
      if (patch.workspace.mode !== undefined) workspace['mode'] = patch.workspace.mode;
      if (patch.workspace.merge_on_accept !== undefined)
        workspace['merge_on_accept'] = patch.workspace.merge_on_accept;
    }
    if (patch.plan?.qa_mode !== undefined) {
      const plan = (raw['plan'] ??= {}) as Record<string, unknown>;
      plan['qa_mode'] = patch.plan.qa_mode;
    }
  };
}
