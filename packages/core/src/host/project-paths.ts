import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { ConfigError } from '@symphony/shared';
import type { SymphonyConfig } from '../config/resolve.js';

/** Path-, tmux-, and socket-safe project key: [A-Za-z0-9_-], others → '_', never empty ('project' fallback). */
export function sanitizeProjectKey(projectId: string): string {
  const key = projectId.replace(/[^A-Za-z0-9_-]/g, '_');
  return key.length > 0 ? key : 'project';
}

export interface ProjectPaths {
  workspaceRoot: string;
  logsRoot: string;
  trackerSocket: string;
  tmuxPrefix: string;
}

/** Resolve the file store root (resolve.ts always sets data_root; guard for direct callers). */
function dataRootOf(config: SymphonyConfig): string {
  return config.tracker.data_root ?? path.join(os.homedir(), '.symphony');
}

/**
 * The per-project slice of the global roots. Each open project gets its own `<root>/<key>` subtree so
 * N projects never collide on worktrees or run logs; `overrides` carries the registry entry's
 * migration pins (`workspace_root`/`logs_root`), which opt a project out of the namespacing.
 */
export function projectPaths(
  globalConfig: SymphonyConfig,
  projectId: string,
  overrides?: { workspaceRoot?: string; logsRoot?: string },
): ProjectPaths {
  const key = sanitizeProjectKey(projectId);
  return {
    workspaceRoot: overrides?.workspaceRoot ?? path.join(globalConfig.workspace.root, key),
    logsRoot: overrides?.logsRoot ?? path.join(globalConfig.logs_root, key),
    trackerSocket: projectTrackerSocketPath(dataRootOf(globalConfig), projectId),
    tmuxPrefix: `symphony-${key}`,
  };
}

/** Usable bytes in `sockaddr_un.sun_path` (total − NUL): 104 on macOS/BSD, 108 on Linux. */
const SUN_PATH_MAX = process.platform === 'darwin' ? 103 : 107;

/** Short, deterministic id for a (data root, project) pair — keys the tmpdir/Windows-pipe fallback. */
function socketKey(dataRoot: string, projectId: string): string {
  return createHash('sha256')
    .update(`${path.resolve(dataRoot)}\0${projectId}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Per-project bridge endpoint: `<data_root>/sockets/<key>.sock`. Mirrors runtime.ts
 * `trackerSocketPath` — Unix domain socket paths are capped (`sun_path`, ~104 bytes on macOS), so a
 * long data_root/home falls back to a short `os.tmpdir()` socket keyed by the data root AND the
 * project id (the bridge listener and the spawned agents' env both call this, so they always agree).
 * Windows uses the named-pipe namespace, which has no such limit.
 */
export function projectTrackerSocketPath(dataRoot: string, projectId: string): string {
  if (process.platform === 'win32')
    return `\\\\.\\pipe\\symphony-tracker-${socketKey(dataRoot, projectId)}`;
  const preferred = path.join(dataRoot, 'sockets', `${sanitizeProjectKey(projectId)}.sock`);
  if (Buffer.byteLength(preferred) <= SUN_PATH_MAX) return preferred;
  const fallback = path.join(os.tmpdir(), `symphony-${socketKey(dataRoot, projectId)}.sock`);
  if (Buffer.byteLength(fallback) > SUN_PATH_MAX)
    throw new ConfigError(
      `tracker socket path too long for this platform: even the ${os.tmpdir()} fallback exceeds ` +
        `${SUN_PATH_MAX} bytes. Set a shorter $TMPDIR or tracker.data_root.`,
    );
  return fallback;
}
