import { sanitizeProjectKey } from '../host/project-paths.js';
import type { SymphonyConfig } from '../config/resolve.js';

/**
 * tmux parses `:` as a window separator and `.` as a pane separator — map anything outside
 * [A-Za-z0-9_-] to `_` so a session name is never misparsed as `<session>:<window>.<pane>`.
 */
export function sanitizeTmuxPart(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * `symphony-<projectKey>-<identifier>` when a project is active (`tracker.project_id` set) — future
 * multi-project hosting needs this to avoid session collisions across projects. Falls back to
 * `symphony-<identifier>` otherwise, keeping legacy single-project / test session names stable.
 */
export function tmuxSessionName(config: SymphonyConfig, identifier: string): string {
  const id = sanitizeTmuxPart(identifier);
  const projectId = config.tracker.project_id;
  if (projectId) return `symphony-${sanitizeProjectKey(projectId)}-${id}`;
  return `symphony-${id}`;
}
