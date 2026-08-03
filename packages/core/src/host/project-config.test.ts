import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectEntrySchema, type ProjectEntry } from '../config/schema.js';
import type { RawFrontMatter } from '../workflow/store.js';
import {
  absolutizeRawPaths,
  composeProjectConfig,
  mergeRaw,
  PROJECT_LAYER_DENYLIST,
  type ComposeInput,
} from './project-config.js';

const entryOf = (o: Record<string, unknown>): ProjectEntry => projectEntrySchema.parse(o);

function input(over: {
  entry?: Record<string, unknown>;
  global?: RawFrontMatter;
  globalBody?: string;
  project?: RawFrontMatter;
  projectBody?: string;
  projectId?: string;
}): ComposeInput {
  const projectId = over.projectId ?? 'acme';
  return {
    projectId,
    entry: entryOf({ name: 'Acme', project_id: projectId, repo: '/repos/acme', ...over.entry }),
    global: { raw: over.global ?? {}, dir: '/g', body: over.globalBody ?? 'GLOBAL BODY' },
    ...(over.project !== undefined || over.projectBody !== undefined
      ? { project: { raw: over.project ?? {}, dir: '/p', body: over.projectBody ?? '' } }
      : {}),
  };
}

describe('mergeRaw', () => {
  it('merges objects recursively and replaces arrays + scalars wholesale', () => {
    const merged = mergeRaw(
      { agent: { model: 'a', env: { A: '1', B: '2' } }, list: [1, 2, 3] },
      { agent: { env: { B: 'x' } }, list: [9] },
    );
    expect(merged).toEqual({ agent: { model: 'a', env: { A: '1', B: 'x' } }, list: [9] });
  });

  it('does not alias nested values from its inputs', () => {
    const layer = { agent: { env: { A: '1' } } };
    const merged = mergeRaw({}, layer) as { agent: { env: Record<string, string> } };
    merged.agent.env['A'] = 'mutated';
    expect(layer.agent.env.A).toBe('1');
  });
});

describe('absolutizeRawPaths', () => {
  it('rewrites relative paths against the declaring file dir', () => {
    const out = absolutizeRawPaths(
      {
        logs_root: 'logs',
        tracker: { data_root: 'store' },
        workspace: { root: 'ws', repo: './r' },
        agent: { config_dir: '.claude' },
        projects: [{ repo: 'r2', config_dir: 'c2', workspace_root: 'w2', logs_root: 'l2' }],
      },
      '/p',
    );
    expect(out).toEqual({
      logs_root: '/p/logs',
      tracker: { data_root: '/p/store' },
      workspace: { root: '/p/ws', repo: '/p/r' },
      agent: { config_dir: '/p/.claude' },
      projects: [
        { repo: '/p/r2', config_dir: '/p/c2', workspace_root: '/p/w2', logs_root: '/p/l2' },
      ],
    });
  });

  it('leaves $VAR, ~ and remote repo URLs untouched (resolveConfig owns those)', () => {
    const raw: RawFrontMatter = {
      logs_root: '$SYMPHONY_LOGS',
      workspace: { root: '~/ws', repo: 'git@github.com:o/r.git' },
    };
    expect(absolutizeRawPaths(raw, '/p')).toEqual(raw);
    expect(absolutizeRawPaths({ workspace: { repo: 'https://x/y.git' } }, '/p')).toEqual({
      workspace: { repo: 'https://x/y.git' },
    });
  });

  it('returns a deep clone and never invents absent keys', () => {
    const raw: RawFrontMatter = { workspace: { root: 'ws' } };
    const out = absolutizeRawPaths(raw, '/p');
    expect((raw['workspace'] as Record<string, unknown>)['root']).toBe('ws');
    expect(Object.keys(out['workspace'] as object)).toEqual(['root']);
    expect(out['tracker']).toBeUndefined();
  });
});

describe('composeProjectConfig — precedence', () => {
  it('takes global-only values', () => {
    const { config } = composeProjectConfig(input({ global: { agent: { effort: 'low' } } }));
    expect(config.agent.effort).toBe('low');
    expect(config.tracker.project_id).toBe('acme');
    expect(config.workspace.repo).toBe('/repos/acme');
  });

  it('takes project-only values', () => {
    const { config } = composeProjectConfig(input({ project: { plan: { effort: 'max' } } }));
    expect(config.plan.effort).toBe('max');
  });

  it('lets the project layer override the global layer', () => {
    const { config } = composeProjectConfig(
      input({ global: { agent: { model: 'g-model' } }, project: { agent: { model: 'p-model' } } }),
    );
    expect(config.agent.model).toBe('p-model');
  });

  it('lets the registry entry beat both layers', () => {
    const { config } = composeProjectConfig(
      input({
        entry: { workspace_mode: 'worktree', config_dir: '/accounts/acme', env: { B: 'entry' } },
        global: {
          workspace: { mode: 'single_dir', repo: '/repos/global' },
          agent: { config_dir: '/accounts/global', env: { A: 'global', B: 'global' } },
        },
        project: { workspace: { mode: 'single_dir' }, agent: { config_dir: '/accounts/project' } },
      }),
    );
    expect(config.workspace.mode).toBe('worktree');
    expect(config.workspace.repo).toBe('/repos/acme');
    expect(config.agent.config_dir).toBe('/accounts/acme');
    // env maps merge per key across layers; the entry wins on collisions.
    expect(config.agent.env).toEqual({ A: 'global', B: 'entry' });
  });

  it('replaces arrays wholesale rather than concatenating them', () => {
    const { config } = composeProjectConfig(
      input({
        global: { tracker: { active_states: ['Todo', 'In Progress'] } },
        project: { tracker: { active_states: ['Doing'] } },
      }),
    );
    expect(config.tracker.active_states).toEqual(['Doing']);
  });
});

describe('composeProjectConfig — project-layer denylist', () => {
  it('strips host-owned keys and reports them, keeping their siblings', () => {
    const { config, ignoredKeys } = composeProjectConfig(
      input({
        global: { tracker: { data_root: '/store' }, polling: { interval_ms: 30_000 } },
        project: {
          projects: [{ name: 'x', project_id: 'x', repo: '/x' }],
          tracker: { data_root: '/hijack', project_id: 'hijack', review_state: 'In Review' },
          polling: { interval_ms: 1 },
          agent: { max_concurrent_agents: 99, max_concurrent_plans: 99, model: 'kept' },
          project_workflow_filename: 'OTHER.md',
        },
      }),
    );
    expect(ignoredKeys.sort()).toEqual([...PROJECT_LAYER_DENYLIST].sort());
    expect(config.tracker.data_root).toBe('/store');
    expect(config.tracker.project_id).toBe('acme');
    expect(config.polling.interval_ms).toBe(30_000);
    expect(config.agent.max_concurrent_agents).toBe(10);
    expect(config.project_workflow_filename).toBe('WORKFLOW.md');
    // Non-denylisted siblings under the same parents survive.
    expect(config.tracker.review_state).toBe('In Review');
    expect(config.agent.model).toBe('kept');
  });

  it('reports nothing when the project layer sets no denylisted key', () => {
    expect(composeProjectConfig(input({ project: { agent: { model: 'm' } } })).ignoredKeys).toEqual(
      [],
    );
  });
});

describe('composeProjectConfig — path resolution + namespacing', () => {
  it('resolves each layer relative to its own dir, then namespaces the roots', () => {
    const { config } = composeProjectConfig(
      input({
        global: { workspace: { root: 'ws' }, logs_root: 'logs' },
        project: { agent: { config_dir: './cfg' } },
      }),
    );
    expect(config.workspace.root).toBe('/g/ws/acme'); // global-relative + namespaced
    expect(config.logs_root).toBe('/g/logs/acme');
    expect(config.agent.config_dir).toBe('/p/cfg'); // project-dir-relative
  });

  it('sanitizes the project key used for namespacing', () => {
    const { config } = composeProjectConfig(
      input({
        projectId: 'acme/app',
        entry: { project_id: 'acme/app' },
        global: { logs_root: '/logs' },
      }),
    );
    expect(config.logs_root).toBe('/logs/acme_app');
  });

  it('skips namespacing when the entry pins the roots (migration pins)', () => {
    const { config } = composeProjectConfig(
      input({
        entry: { workspace_root: '/legacy/ws', logs_root: '/legacy/logs' },
        global: { workspace: { root: '/ws' }, logs_root: '/logs' },
      }),
    );
    expect(config.workspace.root).toBe('/legacy/ws');
    expect(config.logs_root).toBe('/legacy/logs');
  });

  it('skips namespacing when the project layer sets the roots explicitly', () => {
    const { config } = composeProjectConfig(
      input({
        global: { workspace: { root: '/ws' }, logs_root: '/logs' },
        project: { workspace: { root: 'own-ws' }, logs_root: 'own-logs' },
      }),
    );
    expect(config.workspace.root).toBe('/p/own-ws');
    expect(config.logs_root).toBe('/p/own-logs');
  });

  it('namespaces the resolved defaults when nothing sets the roots', () => {
    const { config } = composeProjectConfig(input({}));
    expect(config.workspace.root).toBe(path.join(os.tmpdir(), 'symphony_workspaces', 'acme'));
    expect(config.logs_root).toBe(path.join(os.tmpdir(), 'symphony_logs', 'acme'));
  });
});

describe('composeProjectConfig — prompt body, limits, invariants', () => {
  it("prefers the project's Liquid body", () => {
    expect(composeProjectConfig(input({ projectBody: 'PROJECT BODY' })).promptBody).toBe(
      'PROJECT BODY',
    );
  });

  it('falls back to the global body when the project layer is absent or its body is blank', () => {
    expect(composeProjectConfig(input({})).promptBody).toBe('GLOBAL BODY');
    expect(composeProjectConfig(input({ projectBody: '   \n' })).promptBody).toBe('GLOBAL BODY');
  });

  it('clamps concurrency down to the entry limits but never up', () => {
    const down = composeProjectConfig(
      input({ entry: { limits: { max_concurrent_agents: 2, max_concurrent_plans: 1 } } }),
    ).config;
    expect(down.agent.max_concurrent_agents).toBe(2);
    expect(down.agent.max_concurrent_plans).toBe(1);

    const up = composeProjectConfig(
      input({ entry: { limits: { max_concurrent_agents: 99, max_concurrent_plans: 99 } } }),
    ).config;
    expect(up.agent.max_concurrent_agents).toBe(10);
    expect(up.agent.max_concurrent_plans).toBe(3);
  });

  it('leaves concurrency at the composed values when the entry sets no limits', () => {
    const { config } = composeProjectConfig(
      input({ global: { agent: { max_concurrent_agents: 4 } } }),
    );
    expect(config.agent.max_concurrent_agents).toBe(4);
  });

  it('throws when the composed tracker.project_id diverges from the entry', () => {
    expect(() =>
      composeProjectConfig(
        input({ entry: { project_id: '$SYMPHONY_UNSET_PROJECT_ID' }, projectId: 'acme' }),
      ),
    ).toThrow(/must match/);
  });
});
