import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateLegacyWorkflow } from './migrate-legacy-workflow.js';
import { migrateOpenState } from './migrate-open-state.js';
import { parseConfig, resolveConfig } from './resolve.js';
import { parseWorkflowFile, serializeWorkflowFile } from '../workflow/loader.js';
import type { RawFrontMatter } from '../workflow/store.js';

let tmp: string;
let legacyDir: string;
let globalDir: string;
let legacyPath: string;
let globalPath: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'sym-legacy-'));
  legacyDir = path.join(tmp, 'repo');
  globalDir = path.join(tmp, 'home', '.symphony');
  mkdirSync(legacyDir, { recursive: true });
  legacyPath = path.join(legacyDir, 'WORKFLOW.md');
  globalPath = path.join(globalDir, 'WORKFLOW.md');
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function write(file: string, raw: RawFrontMatter, body = 'do the thing'): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, serializeWorkflowFile(raw, body), 'utf8');
}

function read(file: string): { raw: RawFrontMatter; body: string } {
  const { frontMatter, promptBody } = parseWorkflowFile(readFileSync(file, 'utf8'));
  return { raw: frontMatter as RawFrontMatter, body: promptBody };
}

function entries(raw: RawFrontMatter): Record<string, unknown>[] {
  return (raw['projects'] ?? []) as Record<string, unknown>[];
}

function run(): ReturnType<typeof migrateLegacyWorkflow> {
  return migrateLegacyWorkflow({ legacyPath, globalPath });
}

describe('migrateLegacyWorkflow — skip cases', () => {
  it('skips a plain per-project overrides file (no projects[], no tracker.project_id)', () => {
    write(legacyPath, { agent: { max_turns: 3 } });
    const out = run();
    expect(out.migrated).toBe(false);
    expect(out.reason).toMatch(/already a per-project overrides file/);
    expect(() => read(globalPath)).toThrow();
  });

  it('skips a missing legacy file', () => {
    const out = run();
    expect(out.migrated).toBe(false);
    expect(out.reason).toMatch(/cannot read/);
  });

  it('skips when the legacy path IS the global path', () => {
    write(globalPath, { tracker: { project_id: 'acme' } });
    const out = migrateLegacyWorkflow({ legacyPath: globalPath, globalPath });
    expect(out.migrated).toBe(false);
    expect(out.reason).toMatch(/IS the global file/);
  });

  it('skips when every legacy project is already registered globally', () => {
    write(legacyPath, {
      projects: [{ name: 'Acme', project_id: 'acme', repo: '.' }],
    });
    write(globalPath, {
      projects: [{ name: 'Acme', project_id: 'acme', repo: '/elsewhere' }],
    });
    const out = run();
    expect(out.migrated).toBe(false);
    expect(out.reason).toMatch(/already registered globally/);
    // The pre-existing global entry is untouched.
    expect(entries(read(globalPath).raw)[0]!['repo']).toBe('/elsewhere');
  });
});

describe('migrateLegacyWorkflow — fresh global file', () => {
  it('copies the legacy front matter + body wholesale and absolutizes relative paths', () => {
    write(
      legacyPath,
      {
        tracker: { kind: 'file', project_id: 'acme', data_root: './data' },
        workspace: { repo: '.', root: './ws' },
        projects: [{ name: 'Acme', project_id: 'acme', repo: '.' }],
      },
      'legacy prompt body',
    );
    const out = run();
    expect(out.migrated).toBe(true);
    const { raw, body } = read(globalPath);
    expect(body).toBe('legacy prompt body');
    expect((raw['tracker'] as RawFrontMatter)['data_root']).toBe(path.join(legacyDir, 'data'));
    expect((raw['workspace'] as RawFrontMatter)['repo']).toBe(legacyDir);
    expect(entries(raw)[0]!['repo']).toBe(legacyDir);
    expect(out.notes.some((n) => n.includes('migrated 1 project(s)'))).toBe(true);
  });

  it('synthesizes a registry entry for a legacy active project with no projects[]', () => {
    write(legacyPath, {
      tracker: { kind: 'file', project_id: 'acme' },
      workspace: { repo: '.' },
    });
    const out = run();
    expect(out.migrated).toBe(true);
    expect(entries(read(globalPath).raw)).toEqual([
      { name: 'acme', project_id: 'acme', repo: legacyDir },
    ]);
    expect(out.notes.some((n) => n.includes('synthesized'))).toBe(true);
  });

  it('falls back to the legacy file directory when workspace.repo is unset', () => {
    write(legacyPath, { tracker: { kind: 'file', project_id: 'acme' } });
    const out = run();
    expect(out.migrated).toBe(true);
    expect(entries(read(globalPath).raw)[0]!['repo']).toBe(legacyDir);
    expect(out.notes.some((n) => n.includes('no workspace.repo'))).toBe(true);
  });
});

describe('migrateLegacyWorkflow — merge into an existing global file', () => {
  it('appends only missing entries and never clobbers global keys', () => {
    write(legacyPath, {
      tracker: { kind: 'file', project_id: 'acme' },
      agent: { max_turns: 9 },
      projects: [
        { name: 'Acme', project_id: 'acme', repo: '.' },
        { name: 'Old', project_id: 'old', repo: '/repos/old' },
      ],
    });
    write(
      globalPath,
      {
        agent: { max_turns: 2 },
        projects: [{ name: 'Old', project_id: 'old', repo: '/repos/old-global' }],
      },
      'global body',
    );
    const out = run();
    expect(out.migrated).toBe(true);
    const { raw, body } = read(globalPath);
    expect(body).toBe('global body'); // the global body wins
    expect((raw['agent'] as RawFrontMatter)['max_turns']).toBe(2); // never clobbered
    expect(entries(raw).map((e) => e['project_id'])).toEqual(['old', 'acme']);
    expect(entries(raw)[0]!['repo']).toBe('/repos/old-global');
    expect((raw['tracker'] as RawFrontMatter)['project_id']).toBe('acme'); // global had none
  });

  it('does not copy tracker.project_id when the global file already has one', () => {
    write(legacyPath, {
      tracker: { project_id: 'acme' },
      projects: [{ name: 'Acme', project_id: 'acme', repo: '.' }],
    });
    write(globalPath, {
      tracker: { project_id: 'other' },
      projects: [{ name: 'Other', project_id: 'other', repo: '/repos/other' }],
    });
    const out = run();
    expect(out.migrated).toBe(true);
    expect((read(globalPath).raw['tracker'] as RawFrontMatter)['project_id']).toBe('other');
  });

  it('hoists tracker.project_id alone when the global file has projects but no active one', () => {
    write(legacyPath, { tracker: { project_id: 'acme' }, workspace: { repo: '.' } });
    write(globalPath, {
      projects: [{ name: 'Acme', project_id: 'acme', repo: '/already/here' }],
    });
    const out = run();
    expect(out.migrated).toBe(true);
    const raw = read(globalPath).raw;
    expect((raw['tracker'] as RawFrontMatter)['project_id']).toBe('acme');
    expect(entries(raw)).toHaveLength(1);
    expect(entries(raw)[0]!['repo']).toBe('/already/here');
  });
});

describe('migrateLegacyWorkflow — entry.workflow pinning', () => {
  it('does not pin when the legacy file is exactly <repo>/WORKFLOW.md', () => {
    write(legacyPath, {
      tracker: { project_id: 'acme' },
      projects: [{ name: 'Acme', project_id: 'acme', repo: '.' }],
    });
    run();
    expect(entries(read(globalPath).raw)[0]!['workflow']).toBeUndefined();
  });

  it('pins entry.workflow when the entry repo dir differs from the legacy file dir', () => {
    const otherRepo = path.join(tmp, 'other-repo');
    mkdirSync(otherRepo, { recursive: true });
    write(legacyPath, {
      tracker: { project_id: 'acme' },
      projects: [{ name: 'Acme', project_id: 'acme', repo: otherRepo }],
    });
    const out = run();
    expect(entries(read(globalPath).raw)[0]!['workflow']).toBe(legacyPath);
    expect(out.notes.some((n) => n.includes('pinned workflow:'))).toBe(true);
  });

  it('pins entry.workflow for a remote repo (nothing local to look up)', () => {
    write(legacyPath, {
      tracker: { project_id: 'acme' },
      projects: [{ name: 'Acme', project_id: 'acme', repo: 'git@github.com:acme/acme.git' }],
    });
    run();
    expect(entries(read(globalPath).raw)[0]!['workflow']).toBe(legacyPath);
  });

  it('respects an explicit workflow pin already on the entry', () => {
    write(legacyPath, {
      tracker: { project_id: 'acme' },
      projects: [
        { name: 'Acme', project_id: 'acme', repo: '/repos/acme', workflow: './custom.md' },
      ],
    });
    run();
    expect(entries(read(globalPath).raw)[0]!['workflow']).toBe(path.join(legacyDir, 'custom.md'));
  });

  it('honors a custom project_workflow_filename', () => {
    write(legacyPath, {
      project_workflow_filename: 'WORKFLOW.md',
      tracker: { project_id: 'acme' },
      projects: [{ name: 'Acme', project_id: 'acme', repo: '.' }],
    });
    run();
    expect(entries(read(globalPath).raw)[0]!['workflow']).toBeUndefined();

    rmSync(globalPath);
    write(legacyPath, {
      project_workflow_filename: 'SYMPHONY.md',
      tracker: { project_id: 'acme' },
      projects: [{ name: 'Acme', project_id: 'acme', repo: '.' }],
    });
    run();
    // `<repo>/SYMPHONY.md` would miss `<repo>/WORKFLOW.md` → pinned.
    expect(entries(read(globalPath).raw)[0]!['workflow']).toBe(legacyPath);
  });
});

describe('migrateLegacyWorkflow — idempotency + validation', () => {
  it('leaves the on-disk layout to migrateOpenState (no workspace_root/logs_root pins)', () => {
    const ws = path.join(tmp, 'ws');
    const logs = path.join(tmp, 'logs');
    mkdirSync(path.join(ws, '.repo', '.git'), { recursive: true });
    mkdirSync(logs, { recursive: true });
    write(legacyPath, {
      tracker: { project_id: 'acme' },
      workspace: { repo: '.', root: ws },
      logs_root: logs,
    });
    run();
    const entry = entries(read(globalPath).raw)[0]!;
    expect(entry['workspace_root']).toBeUndefined();
    expect(entry['logs_root']).toBeUndefined();
    // …but the roots themselves moved over, so migrateOpenState can still pin them.
    const raw = read(globalPath).raw;
    expect((raw['workspace'] as RawFrontMatter)['root']).toBe(ws);
    expect(raw['logs_root']).toBe(logs);
    const open = migrateOpenState(raw, {
      resolvedGlobal: resolveConfig(parseConfig(raw), globalDir),
    });
    expect(open.changed).toBe(true);
    expect(entries(raw)[0]!['workspace_root']).toBe(ws);
    expect(entries(raw)[0]!['logs_root']).toBe(logs);
  });

  it('is idempotent — a second run rewrites nothing', () => {
    write(legacyPath, {
      tracker: { project_id: 'acme' },
      projects: [{ name: 'Acme', project_id: 'acme', repo: '.' }],
    });
    expect(run().migrated).toBe(true);
    const after = readFileSync(globalPath, 'utf8');
    const second = run();
    expect(second.migrated).toBe(false);
    expect(readFileSync(globalPath, 'utf8')).toBe(after);
  });

  it('refuses to write when the merged config is invalid', () => {
    write(legacyPath, {
      tracker: { project_id: 'acme' },
      projects: [{ name: 'Acme', project_id: 'acme', repo: '.', limits: { bogus_key: 1 } }],
    });
    const out = run();
    expect(out.migrated).toBe(false);
    expect(out.reason).toMatch(/refusing to write/);
    expect(() => read(globalPath)).toThrow();
  });
});

describe('migrateLegacyWorkflow + migrateOpenState compose', () => {
  it('hoists then opens the legacy active project', () => {
    write(legacyPath, {
      tracker: { kind: 'file', project_id: 'acme' },
      workspace: { repo: '.' },
      projects: [{ name: 'Acme', project_id: 'acme', repo: '.' }],
    });
    expect(run().migrated).toBe(true);

    const { raw, body } = read(globalPath);
    const config = resolveConfig(parseConfig(raw), globalDir);
    const open = migrateOpenState(raw, { resolvedGlobal: config });
    expect(open.changed).toBe(true);
    expect(entries(raw)[0]).toMatchObject({ project_id: 'acme', repo: legacyDir, open: true });
    // The composed result is still a valid config (what ProjectHost.persistGlobal would write).
    expect(() => resolveConfig(parseConfig(raw), globalDir)).not.toThrow();
    expect(body).toBe('do the thing');
  });
});
