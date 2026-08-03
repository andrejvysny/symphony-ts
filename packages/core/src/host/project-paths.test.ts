import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig, resolveConfig, type SymphonyConfig } from '../config/resolve.js';
import { projectPaths, projectTrackerSocketPath, sanitizeProjectKey } from './project-paths.js';

function cfg(over: Record<string, unknown> = {}): SymphonyConfig {
  return resolveConfig(parseConfig({ tracker: { kind: 'memory' }, ...over }), '/base');
}

describe('sanitizeProjectKey', () => {
  it('keeps [A-Za-z0-9_-] and replaces everything else with _', () => {
    expect(sanitizeProjectKey('my-proj_1')).toBe('my-proj_1');
    expect(sanitizeProjectKey('a.b/c')).toBe('a_b_c');
    expect(sanitizeProjectKey('../escape')).toBe('___escape');
    expect(sanitizeProjectKey('projekt-ĉ')).toBe('projekt-_');
    expect(sanitizeProjectKey('a b')).toBe('a_b');
  });

  it('never returns an empty key', () => {
    expect(sanitizeProjectKey('')).toBe('project');
  });
});

describe('projectPaths', () => {
  it('namespaces workspace.root and logs_root under the sanitized key', () => {
    const p = projectPaths(cfg({ workspace: { root: '/ws' }, logs_root: '/logs' }), 'acme/app');
    expect(p.workspaceRoot).toBe(path.join('/ws', 'acme_app'));
    expect(p.logsRoot).toBe(path.join('/logs', 'acme_app'));
    expect(p.tmuxPrefix).toBe('symphony-acme_app');
  });

  it('passes migration-pin overrides through verbatim', () => {
    const p = projectPaths(cfg({ workspace: { root: '/ws' }, logs_root: '/logs' }), 'acme', {
      workspaceRoot: '/legacy/ws',
      logsRoot: '/legacy/logs',
    });
    expect(p.workspaceRoot).toBe('/legacy/ws');
    expect(p.logsRoot).toBe('/legacy/logs');
    // The socket is never overridable — it is derived from data_root + project id.
    expect(p.trackerSocket).toBe(
      projectTrackerSocketPath(path.join(os.homedir(), '.symphony'), 'acme'),
    );
  });
});

describe.skipIf(process.platform === 'win32')('projectTrackerSocketPath', () => {
  it('sits under <data_root>/sockets for a short data root', () => {
    expect(projectTrackerSocketPath('/tmp/sym', 'acme')).toBe('/tmp/sym/sockets/acme.sock');
    expect(projectTrackerSocketPath('/tmp/sym', 'a/b')).toBe('/tmp/sym/sockets/a_b.sock');
  });

  it('falls back to a short tmpdir socket when the path would exceed sun_path', () => {
    const sock = projectTrackerSocketPath(`/tmp/${'x'.repeat(120)}`, 'acme');
    expect(sock.startsWith(os.tmpdir())).toBe(true);
    expect(Buffer.byteLength(sock)).toBeLessThanOrEqual(103);
  });

  it('gives two projects under the same long data root distinct fallback sockets', () => {
    const root = `/tmp/${'y'.repeat(120)}`;
    const a = projectTrackerSocketPath(root, 'alpha');
    const b = projectTrackerSocketPath(root, 'beta');
    expect(a).not.toBe(b);
    expect(a).toBe(projectTrackerSocketPath(root, 'alpha')); // deterministic
  });
});
