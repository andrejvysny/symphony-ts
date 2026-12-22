import os from 'node:os';
import path from 'node:path';
import { configSchema, type ParsedConfig } from './schema.js';

/** Resolved config: workspace.root + logs_root guaranteed absolute; `$VAR`/`~` expanded. */
export type SymphonyConfig = ParsedConfig & {
  workspace: ParsedConfig['workspace'] & { root: string };
  logs_root: string;
};

const VAR_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;

/** Resolve a value of the form `$NAME` from the environment; otherwise return as-is. */
function resolveVar(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const m = VAR_RE.exec(value);
  if (!m) return value;
  const env = process.env[m[1]!];
  return env && env.length > 0 ? env : undefined;
}

export function isRemoteRepo(repo: string): boolean {
  return /:\/\//.test(repo) || /^[^/]+@[^/]+:/.test(repo); // scheme:// or git@host:path
}

function expandPath(value: string, baseDir: string): string {
  let p = value;
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  return path.resolve(baseDir, p);
}

/** Resolve `$VAR` indirection in each env-map value; drop keys whose `$VAR` is unset. */
function resolveEnvMap(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    const r = resolveVar(v);
    if (r !== undefined) out[k] = r;
  }
  return out;
}

/**
 * Pre-parse normalization: lets legacy Elixir WORKFLOW.md files (which use a
 * `codex:` block and no `agent:` block) keep working by mapping codex timeouts
 * onto the agent block. A block whose lines are all commented out parses as null; it means "unset".
 */
export function normalizeRawConfig(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const obj = Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(([, v]) => v !== null),
  );
  const codex = obj['codex'];
  if (obj['agent'] === undefined && typeof codex === 'object' && codex !== null) {
    const c = codex as Record<string, unknown>;
    const agent: Record<string, unknown> = { backend: 'codex-cli' };
    if (typeof c['turn_timeout_ms'] === 'number') agent['turn_timeout_ms'] = c['turn_timeout_ms'];
    if (typeof c['stall_timeout_ms'] === 'number')
      agent['stall_timeout_ms'] = c['stall_timeout_ms'];
    obj['agent'] = agent;
  }
  return obj;
}

/** Parse a raw YAML object into a validated config (throws ZodError on failure). */
export function parseConfig(raw: unknown): ParsedConfig {
  return configSchema.parse(normalizeRawConfig(raw));
}

/**
 * Resolve `$VAR` indirection and path expansion. `workflowDir` is the directory
 * of WORKFLOW.md (relative paths resolve against it).
 */
export function resolveConfig(parsed: ParsedConfig, workflowDir: string): SymphonyConfig {
  const tracker = { ...parsed.tracker };

  // project_id (active project key): resolve `$VAR` indirection; drop when unset.
  const projectId = resolveVar(tracker.project_id);
  if (projectId !== undefined) tracker.project_id = projectId;
  else if (tracker.project_id !== undefined) delete tracker.project_id;

  // data_root (file store): resolve `$VAR`, default to ~/.symphony, always store absolute.
  const rawDataRoot = resolveVar(tracker.data_root);
  const dataRootBase = rawDataRoot ?? path.join(os.homedir(), '.symphony');
  tracker.data_root = expandPath(dataRootBase, workflowDir);

  const workspace = { ...parsed.workspace };
  const rawRoot = resolveVar(workspace.root);
  const rootBase = rawRoot ?? path.join(os.tmpdir(), 'symphony_workspaces');
  const root = expandPath(rootBase, workflowDir);

  const rawRepo = resolveVar(workspace.repo);
  let repo: string | undefined;
  if (rawRepo !== undefined)
    repo = isRemoteRepo(rawRepo) ? rawRepo : expandPath(rawRepo, workflowDir);

  const resolvedWorkspace = { ...workspace, root, ...(repo !== undefined ? { repo } : {}) };
  if (repo === undefined) delete resolvedWorkspace.repo;

  const rawLogsRoot = resolveVar(parsed.logs_root);
  const logsRootBase = rawLogsRoot ?? path.join(os.tmpdir(), 'symphony_logs');
  const logs_root = expandPath(logsRootBase, workflowDir);

  // agent.config_dir (CLAUDE_CONFIG_DIR): expand `$VAR`/`~`, store absolute; resolve env-map `$VAR`s.
  const agent = { ...parsed.agent };
  const agentConfigDir = resolveVar(agent.config_dir);
  if (agentConfigDir !== undefined) agent.config_dir = expandPath(agentConfigDir, workflowDir);
  else if (agent.config_dir !== undefined) delete agent.config_dir;
  if (agent.env !== undefined) agent.env = resolveEnvMap(agent.env);

  // Per-project overrides: same expansion for each registered project's path-valued fields + env.
  const projects = parsed.projects.map((p) => {
    const next = { ...p };
    for (const key of ['config_dir', 'workspace_root', 'logs_root', 'workflow'] as const) {
      const v = resolveVar(next[key]);
      if (v !== undefined) next[key] = expandPath(v, workflowDir);
      else if (next[key] !== undefined) delete next[key];
    }
    if (next.env !== undefined) next.env = resolveEnvMap(next.env);
    return next;
  });

  return { ...parsed, tracker, agent, projects, workspace: resolvedWorkspace, logs_root };
}
