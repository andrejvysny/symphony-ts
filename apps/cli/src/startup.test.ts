import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  migrateLegacyWorkflow,
  migrateOpenState,
  parseConfig,
  parseWorkflowFile,
  resolveConfig,
  type ProjectEntry,
  type RawFrontMatter,
} from '@symphony/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findProjectForCwd,
  globalWorkflowPath,
  resolveTicketProject,
  resolveWorkflowSource,
  type RawLayer,
} from './startup.js';

let tmp: string;
let home: string;
let repo: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'sym-cli-'));
  home = path.join(tmp, 'home');
  repo = path.join(tmp, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeWorkflow(file: string, yaml: string, body = 'do it'): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `---\n${yaml}\n---\n\n${body}\n`, 'utf8');
}

function readRaw(file: string): RawFrontMatter {
  return parseWorkflowFile(readFileSync(file, 'utf8')).frontMatter as RawFrontMatter;
}

function layer(file: string): RawLayer {
  const { frontMatter, promptBody } = parseWorkflowFile(readFileSync(file, 'utf8'));
  return { raw: frontMatter as RawFrontMatter, dir: path.dirname(file), body: promptBody };
}

function entries(raw: RawFrontMatter): Record<string, unknown>[] {
  return (raw['projects'] ?? []) as Record<string, unknown>[];
}

const never = (): boolean => false;

describe('globalWorkflowPath', () => {
  it('is <home>/.symphony/WORKFLOW.md (the tracker data_root default)', () => {
    expect(globalWorkflowPath('/h')).toBe(path.join('/h', '.symphony', 'WORKFLOW.md'));
  });
});

describe('resolveWorkflowSource', () => {
  it('--workflow beats a legacy ./WORKFLOW.md and the global file', () => {
    const src = resolveWorkflowSource(
      { explicit: 'custom.md' },
      { cwd: repo, homeDir: home, exists: () => true },
    );
    expect(src).toMatchObject({ path: path.join(repo, 'custom.md'), mode: 'explicit' });
    expect(src.legacyPath).toBeUndefined();
  });

  it('a .md positional is explicit too', () => {
    const src = resolveWorkflowSource(
      { positional: 'other/W.md' },
      { cwd: repo, homeDir: home, exists: () => true },
    );
    expect(src).toMatchObject({ path: path.join(repo, 'other/W.md'), mode: 'explicit' });
  });

  it('a non-.md positional (a subcommand) is not a config path', () => {
    const src = resolveWorkflowSource(
      { positional: 'ticket' },
      { cwd: repo, homeDir: home, exists: never },
    );
    expect(src).toMatchObject({ path: globalWorkflowPath(home), mode: 'global' });
  });

  it('a ./WORKFLOW.md in the cwd selects the GLOBAL file in legacy mode', () => {
    const src = resolveWorkflowSource({}, { cwd: repo, homeDir: home, exists: () => true });
    expect(src.mode).toBe('legacy');
    expect(src.path).toBe(globalWorkflowPath(home)); // still the global file
    expect(src.legacyPath).toBe(path.join(repo, 'WORKFLOW.md'));
  });

  it('falls back to the global file when the cwd has none', () => {
    const src = resolveWorkflowSource({}, { cwd: repo, homeDir: home, exists: never });
    expect(src).toMatchObject({ path: globalWorkflowPath(home), mode: 'global' });
  });

  it('never treats the global file itself as a legacy candidate', () => {
    const globalDir = path.dirname(globalWorkflowPath(home));
    const src = resolveWorkflowSource({}, { cwd: globalDir, homeDir: home, exists: () => true });
    expect(src.mode).toBe('global');
  });
});

describe('resolveWorkflowSource + migrateLegacyWorkflow (the bare-symphony startup path)', () => {
  it('hoists the cwd legacy file into the global one, then migrateOpenState opens it', () => {
    writeWorkflow(
      path.join(repo, 'WORKFLOW.md'),
      [
        'tracker:',
        '  kind: file',
        '  project_id: acme',
        `  data_root: ${path.join(tmp, 'data')}`,
        'workspace:',
        '  repo: .',
        'projects:',
        '  - name: Acme',
        '    project_id: acme',
        '    repo: .',
      ].join('\n'),
    );
    const src = resolveWorkflowSource({}, { cwd: repo, homeDir: home });
    expect(src.mode).toBe('legacy');

    const out = migrateLegacyWorkflow({ legacyPath: src.legacyPath!, globalPath: src.path });
    expect(out.migrated).toBe(true);

    const raw = readRaw(src.path);
    expect(entries(raw)[0]).toMatchObject({ project_id: 'acme', repo });
    // The legacy file is untouched and still the per-project layer.
    expect(readRaw(path.join(repo, 'WORKFLOW.md'))['projects']).toHaveLength(1);

    const config = resolveConfig(parseConfig(raw), path.dirname(src.path));
    expect(migrateOpenState(raw, { resolvedGlobal: config }).changed).toBe(true);
    expect(entries(raw)[0]!['open']).toBe(true);
  });

  it('a second run is a no-op (idempotent across both migrations)', () => {
    writeWorkflow(
      path.join(repo, 'WORKFLOW.md'),
      ['tracker:', '  project_id: acme', 'workspace:', '  repo: .'].join('\n'),
    );
    const src = resolveWorkflowSource({}, { cwd: repo, homeDir: home });
    expect(
      migrateLegacyWorkflow({ legacyPath: src.legacyPath!, globalPath: src.path }).migrated,
    ).toBe(true);
    const first = readFileSync(src.path, 'utf8');
    const second = migrateLegacyWorkflow({ legacyPath: src.legacyPath!, globalPath: src.path });
    expect(second.migrated).toBe(false);
    expect(readFileSync(src.path, 'utf8')).toBe(first);
  });

  it('leaves a plain per-project overrides file alone', () => {
    writeWorkflow(path.join(repo, 'WORKFLOW.md'), 'agent:\n  max_turns: 4');
    const src = resolveWorkflowSource({}, { cwd: repo, homeDir: home });
    const out = migrateLegacyWorkflow({ legacyPath: src.legacyPath!, globalPath: src.path });
    expect(out.migrated).toBe(false);
    expect(() => readFileSync(src.path, 'utf8')).toThrow();
  });

  it('pins entry.workflow when the legacy file does not sit in the project repo', () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    writeWorkflow(
      path.join(elsewhere, 'WORKFLOW.md'),
      [
        'tracker:',
        '  project_id: acme',
        'projects:',
        '  - name: Acme',
        '    project_id: acme',
        `    repo: ${repo}`,
      ].join('\n'),
    );
    const src = resolveWorkflowSource({}, { cwd: elsewhere, homeDir: home });
    migrateLegacyWorkflow({ legacyPath: src.legacyPath!, globalPath: src.path });
    expect(entries(readRaw(src.path))[0]!['workflow']).toBe(path.join(elsewhere, 'WORKFLOW.md'));
  });
});

// ---- project resolution by cwd ----

function globalWith(projects: Array<Record<string, unknown>>): {
  layer: RawLayer;
  projects: ProjectEntry[];
} {
  const file = globalWorkflowPath(home);
  const yaml = [
    'tracker:',
    '  kind: file',
    `  data_root: ${path.join(tmp, 'data')}`,
    // An empty `projects:` key decodes to null (not []), which the schema rejects — omit it.
    ...(projects.length > 0
      ? [
          'projects:',
          ...projects.flatMap((p) =>
            Object.entries(p).map(([k, v], i) => `  ${i === 0 ? '- ' : '  '}${k}: ${String(v)}`),
          ),
        ]
      : []),
  ].join('\n');
  writeWorkflow(file, yaml);
  const l = layer(file);
  return { layer: l, projects: resolveConfig(parseConfig(l.raw), l.dir).projects };
}

describe('findProjectForCwd', () => {
  it('matches the cwd itself', () => {
    const g = globalWith([{ name: 'Acme', project_id: 'acme', repo }]);
    expect(findProjectForCwd(g.projects, g.layer, { cwd: repo })?.project_id).toBe('acme');
  });

  it('matches the git toplevel when the cwd is a subdirectory', () => {
    const sub = path.join(repo, 'packages', 'thing');
    mkdirSync(sub, { recursive: true });
    const g = globalWith([{ name: 'Acme', project_id: 'acme', repo }]);
    expect(findProjectForCwd(g.projects, g.layer, { cwd: sub })).toBeUndefined();
    expect(findProjectForCwd(g.projects, g.layer, { cwd: sub, toplevel: repo })?.project_id).toBe(
      'acme',
    );
  });

  it('resolves a registry repo relative to the GLOBAL file dir, not the cwd', () => {
    const nested = path.join(home, '.symphony', 'nested');
    mkdirSync(nested, { recursive: true });
    const g = globalWith([{ name: 'N', project_id: 'n', repo: './nested' }]);
    expect(findProjectForCwd(g.projects, g.layer, { cwd: nested })?.project_id).toBe('n');
  });

  it('ignores remote repos and returns undefined with no match', () => {
    const g = globalWith([
      { name: 'R', project_id: 'r', repo: 'git@github.com:a/b.git' },
      { name: 'Acme', project_id: 'acme', repo },
    ]);
    expect(
      findProjectForCwd(g.projects, g.layer, { cwd: path.join(tmp, 'nowhere') }),
    ).toBeUndefined();
  });
});

describe('resolveTicketProject', () => {
  const outside = (): string => path.join(tmp, 'unrelated');

  it('uses --project when given', () => {
    const g = globalWith([
      { name: 'A', project_id: 'a', repo },
      { name: 'B', project_id: 'b', repo: path.join(tmp, 'b') },
    ]);
    const res = resolveTicketProject({
      projects: g.projects,
      global: g.layer,
      requested: 'b',
      cwd: repo,
    });
    expect(res).toMatchObject({ ok: true, how: 'flag' });
    expect(res.ok && res.entry.project_id).toBe('b');
  });

  it('errors on an unknown --project, listing the registered ids', () => {
    const g = globalWith([{ name: 'A', project_id: 'a', repo }]);
    const res = resolveTicketProject({
      projects: g.projects,
      global: g.layer,
      requested: 'nope',
      cwd: repo,
    });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/unknown project "nope".*registered: a/);
  });

  it('prefers the cwd repo over the sole-project fallback', () => {
    const g = globalWith([
      { name: 'A', project_id: 'a', repo: path.join(tmp, 'a') },
      { name: 'Acme', project_id: 'acme', repo },
    ]);
    const res = resolveTicketProject({ projects: g.projects, global: g.layer, cwd: repo });
    expect(res).toMatchObject({ ok: true, how: 'cwd' });
    expect(res.ok && res.entry.project_id).toBe('acme');
  });

  it('falls back to the only registered project', () => {
    const g = globalWith([{ name: 'A', project_id: 'a', repo }]);
    const res = resolveTicketProject({ projects: g.projects, global: g.layer, cwd: outside() });
    expect(res).toMatchObject({ ok: true, how: 'sole' });
  });

  it('is ambiguous with several projects and no cwd match', () => {
    const g = globalWith([
      { name: 'A', project_id: 'a', repo: path.join(tmp, 'a') },
      { name: 'B', project_id: 'b', repo: path.join(tmp, 'b') },
    ]);
    const res = resolveTicketProject({ projects: g.projects, global: g.layer, cwd: outside() });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/--project <id>.*registered: a, b/);
  });

  it('errors when nothing is registered at all', () => {
    const g = globalWith([]);
    const res = resolveTicketProject({ projects: g.projects, global: g.layer, cwd: repo });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/no registered projects/);
  });
});
