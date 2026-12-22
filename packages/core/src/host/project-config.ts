import path from 'node:path';
import { ConfigError } from '@symphony/shared';
import {
  isRemoteRepo,
  parseConfig,
  resolveConfig,
  type SymphonyConfig,
} from '../config/resolve.js';
import type { ProjectEntry } from '../config/schema.js';
import type { RawFrontMatter } from '../workflow/store.js';
import { sanitizeProjectKey } from './project-paths.js';

/** Dot-paths a per-project WORKFLOW.md may NOT set (owned by the global file / the host). */
export const PROJECT_LAYER_DENYLIST: readonly string[] = [
  'projects',
  'tracker.data_root',
  'tracker.project_id',
  'polling',
  'agent.max_concurrent_agents',
  'agent.max_concurrent_plans',
  'project_workflow_filename',
];

export interface ComposeInput {
  projectId: string;
  entry: ProjectEntry;
  global: { raw: RawFrontMatter; dir: string; body: string };
  project?: { raw: RawFrontMatter; dir: string; body: string } | undefined;
}

export interface ComposedProjectConfig {
  config: SymphonyConfig;
  promptBody: string;
  /** Denylisted dot-paths that were present in the project layer and dropped (operator feedback). */
  ignoredKeys: string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Objects merge recursively; arrays and scalars replace wholesale (later layers win). */
export function mergeRaw(...layers: RawFrontMatter[]): RawFrontMatter {
  const out: RawFrontMatter = {};
  for (const layer of layers) mergeInto(out, layer);
  return out;
}

function mergeInto(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(source)) {
    const cur = target[k];
    if (isPlainObject(v) && isPlainObject(cur)) mergeInto(cur, v);
    else target[k] = typeof v === 'object' && v !== null ? structuredClone(v) : v;
  }
}

/** `$VAR` indirection and `~` expansion belong to resolveConfig — never pre-resolve them here. */
const VAR_PREFIX_RE = /^\$[A-Za-z_]/;

function absolutize(value: unknown, baseDir: string, allowRemote: boolean): unknown {
  if (typeof value !== 'string' || value.length === 0) return value;
  if (VAR_PREFIX_RE.test(value)) return value;
  if (value === '~' || value.startsWith('~/')) return value;
  if (allowRemote && isRemoteRepo(value)) return value;
  return path.resolve(baseDir, value);
}

function absField(
  obj: Record<string, unknown>,
  key: string,
  baseDir: string,
  allowRemote = false,
): void {
  if (!(key in obj)) return;
  obj[key] = absolutize(obj[key], baseDir, allowRemote);
}

/**
 * Rewrite a layer's relative paths against the dir of the file that DECLARED them, so layers written
 * next to different WORKFLOW.md files can be merged and then resolved once against the global dir.
 * Returns a mutated deep clone; the input is untouched.
 */
export function absolutizeRawPaths(raw: RawFrontMatter, baseDir: string): RawFrontMatter {
  const out = structuredClone(raw);
  absField(out, 'logs_root', baseDir);
  const tracker = out['tracker'];
  if (isPlainObject(tracker)) absField(tracker, 'data_root', baseDir);
  const workspace = out['workspace'];
  if (isPlainObject(workspace)) {
    absField(workspace, 'root', baseDir);
    absField(workspace, 'repo', baseDir, true);
  }
  const agent = out['agent'];
  if (isPlainObject(agent)) absField(agent, 'config_dir', baseDir);
  const projects = out['projects'];
  if (Array.isArray(projects)) {
    for (const entry of projects) {
      if (!isPlainObject(entry)) continue;
      absField(entry, 'repo', baseDir, true);
      for (const key of ['config_dir', 'workspace_root', 'logs_root', 'workflow'])
        absField(entry, key, baseDir);
    }
  }
  return out;
}

/** Drop every denylisted dot-path from a project layer, reporting what was dropped. */
function stripDenylisted(raw: RawFrontMatter): { raw: RawFrontMatter; ignoredKeys: string[] } {
  const ignoredKeys: string[] = [];
  for (const dotted of PROJECT_LAYER_DENYLIST) {
    const parts = dotted.split('.');
    const leaf = parts.pop()!;
    let node: unknown = raw;
    for (const part of parts) node = isPlainObject(node) ? node[part] : undefined;
    if (isPlainObject(node) && leaf in node) {
      delete node[leaf];
      ignoredKeys.push(dotted);
    }
  }
  return { raw, ignoredKeys };
}

/** The registry entry rendered as a raw layer — the highest-precedence overrides. */
function entryLayer(entry: ProjectEntry): RawFrontMatter {
  const workspace: Record<string, unknown> = { repo: entry.repo };
  if (entry.workspace_mode !== undefined) workspace['mode'] = entry.workspace_mode;
  if (entry.workspace_root !== undefined) workspace['root'] = entry.workspace_root;
  const agent: Record<string, unknown> = {};
  if (entry.config_dir !== undefined) agent['config_dir'] = entry.config_dir;
  if (entry.env !== undefined) agent['env'] = entry.env;
  return {
    tracker: { project_id: entry.project_id },
    workspace,
    agent,
    ...(entry.logs_root !== undefined ? { logs_root: entry.logs_root } : {}),
    ...(entry.pipeline !== undefined ? { pipeline: entry.pipeline } : {}),
  };
}

/** Whether a raw layer explicitly set a dot-path (an explicit pin opts out of path namespacing). */
function hasRawPath(raw: RawFrontMatter, dotted: string): boolean {
  const parts = dotted.split('.');
  const leaf = parts.pop()!;
  let node: unknown = raw;
  for (const part of parts) node = isPlainObject(node) ? node[part] : undefined;
  return isPlainObject(node) && leaf in node;
}

/**
 * Compose one open project's effective config: global raw front matter ← project raw front matter
 * (denylisted keys stripped) ← registry-entry overrides, parsed + resolved once, then namespaced
 * onto `<root>/<projectKey>` so N projects never collide on worktrees or logs.
 */
export function composeProjectConfig(input: ComposeInput): ComposedProjectConfig {
  const { projectId, entry, global, project } = input;
  const g = absolutizeRawPaths(global.raw, global.dir);
  const stripped = project
    ? stripDenylisted(absolutizeRawPaths(project.raw, project.dir))
    : { raw: {} as RawFrontMatter, ignoredKeys: [] };
  const config = resolveConfig(
    parseConfig(mergeRaw(g, stripped.raw, entryLayer(entry))),
    global.dir,
  );

  const key = sanitizeProjectKey(projectId);
  if (entry.workspace_root === undefined && !hasRawPath(stripped.raw, 'workspace.root'))
    config.workspace.root = path.join(config.workspace.root, key);
  if (entry.logs_root === undefined && !hasRawPath(stripped.raw, 'logs_root'))
    config.logs_root = path.join(config.logs_root, key);

  config.agent.max_concurrent_agents = Math.min(
    entry.limits?.max_concurrent_agents ?? Infinity,
    config.agent.max_concurrent_agents,
  );
  config.agent.max_concurrent_plans = Math.min(
    entry.limits?.max_concurrent_plans ?? Infinity,
    config.agent.max_concurrent_plans,
  );

  // resolveAgentEnv (and every per-project lookup) matches registry entries by this id.
  if (config.tracker.project_id !== entry.project_id)
    throw new ConfigError(
      `project config for "${entry.project_id}" resolved tracker.project_id=` +
        `"${config.tracker.project_id ?? ''}"; the two must match`,
    );

  const projectBody = project?.body.trim();
  return {
    config,
    promptBody: projectBody !== undefined && projectBody.length > 0 ? project!.body : global.body,
    ignoredKeys: stripped.ignoredKeys,
  };
}
