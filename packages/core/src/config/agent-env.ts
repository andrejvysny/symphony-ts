import type { SymphonyConfig } from './resolve.js';

/**
 * The effective environment injected into the agent process (SDK subprocess + CLI child) for the
 * ACTIVE project — the lever that selects which local Claude account/subscription the agent uses.
 * Layered project-overrides-global: the global `agent.config_dir`/`agent.env`, then the active
 * project's `config_dir`/`env`. `config_dir` folds into `CLAUDE_CONFIG_DIR` (an explicit
 * `env.CLAUDE_CONFIG_DIR` at a level overrides that level's `config_dir` sugar). Empty when nothing
 * is configured, so callers only inject an `env` when there is something to inject.
 */
export function resolveAgentEnv(config: SymphonyConfig): Record<string, string> {
  const g = config.agent;
  const proj = config.projects.find((p) => p.project_id === config.tracker.project_id);
  const env: Record<string, string> = {};
  if (g.config_dir) env['CLAUDE_CONFIG_DIR'] = g.config_dir;
  Object.assign(env, g.env ?? {});
  if (proj?.config_dir) env['CLAUDE_CONFIG_DIR'] = proj.config_dir;
  Object.assign(env, proj?.env ?? {});
  return env;
}
