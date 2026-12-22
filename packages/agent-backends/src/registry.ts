import type { CodingAgentBackend } from './backend.js';
import { ClaudeCodeSdkBackend } from './claude-sdk/claude-sdk-backend.js';
import { cliBackendFor } from './cli-stream-json/cli-backend.js';

export type BackendKind = 'claude-sdk' | 'claude-cli' | 'codex-cli' | 'opencode-cli';

export interface BackendFactoryOptions {
  /** Override the agent binary (claude-sdk: which Claude Code to run; default `claude` on PATH). */
  command?: string;
}

/** Construct a coding-agent backend by kind. */
export function createBackend(
  kind: BackendKind,
  opts: BackendFactoryOptions = {},
): CodingAgentBackend {
  switch (kind) {
    case 'claude-sdk':
      return new ClaudeCodeSdkBackend(opts.command !== undefined ? { command: opts.command } : {});
    case 'claude-cli':
    case 'codex-cli':
    case 'opencode-cli':
      return cliBackendFor(kind, opts.command);
    default:
      throw new Error(`unknown backend kind: ${String(kind)}`);
  }
}
