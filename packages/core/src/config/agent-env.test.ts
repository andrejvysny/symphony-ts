import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveAgentEnv } from './agent-env.js';
import { parseConfig, resolveConfig } from './resolve.js';

function cfg(raw: Record<string, unknown>) {
  return resolveConfig(parseConfig(raw), '/tmp');
}

describe('resolveAgentEnv', () => {
  it('folds the global config_dir into CLAUDE_CONFIG_DIR', () => {
    const c = cfg({ tracker: { kind: 'file' }, agent: { config_dir: '/home/u/.claude-personal' } });
    expect(resolveAgentEnv(c)).toEqual({ CLAUDE_CONFIG_DIR: '/home/u/.claude-personal' });
  });

  it('expands ~ in config_dir to an absolute path', () => {
    const c = cfg({ tracker: { kind: 'file' }, agent: { config_dir: '~/.claude-personal' } });
    expect(resolveAgentEnv(c)['CLAUDE_CONFIG_DIR']).toBe(
      path.join(os.homedir(), '.claude-personal'),
    );
  });

  it('lets a project override the global account (config_dir + env merge)', () => {
    const c = cfg({
      tracker: { kind: 'file', project_id: 'p2' },
      agent: { config_dir: '/g/.claude', env: { A: '1', B: 'g' } },
      projects: [
        { name: 'P1', project_id: 'p1', repo: '/r1' },
        {
          name: 'P2',
          project_id: 'p2',
          repo: '/r2',
          config_dir: '/home/u/.claude-personal',
          env: { B: 'p', C: '3' },
        },
      ],
    });
    expect(resolveAgentEnv(c)).toEqual({
      CLAUDE_CONFIG_DIR: '/home/u/.claude-personal',
      A: '1',
      B: 'p',
      C: '3',
    });
  });

  it('uses the global default when the active project sets no override', () => {
    const c = cfg({
      tracker: { kind: 'file', project_id: 'p1' },
      agent: { config_dir: '/g/.claude' },
      projects: [{ name: 'P1', project_id: 'p1', repo: '/r1' }],
    });
    expect(resolveAgentEnv(c)).toEqual({ CLAUDE_CONFIG_DIR: '/g/.claude' });
  });

  it('is empty when nothing is configured', () => {
    const c = cfg({ tracker: { kind: 'file' }, agent: {} });
    expect(resolveAgentEnv(c)).toEqual({});
  });

  it('lets an explicit env.CLAUDE_CONFIG_DIR override the config_dir sugar at the same level', () => {
    const c = cfg({
      tracker: { kind: 'file' },
      agent: { config_dir: '/a', env: { CLAUDE_CONFIG_DIR: '/b' } },
    });
    expect(resolveAgentEnv(c)).toEqual({ CLAUDE_CONFIG_DIR: '/b' });
  });
});
