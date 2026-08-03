import { describe, expect, it } from 'vitest';
import { migrateOpenState } from './migrate-open-state.js';
import { parseConfig, resolveConfig, type SymphonyConfig } from './resolve.js';
import type { RawFrontMatter } from '../workflow/store.js';

const never = (): boolean => false;

function resolved(raw: RawFrontMatter): SymphonyConfig {
  return resolveConfig(parseConfig(raw), '/g');
}

/** Legacy front matter: a single active project addressed by tracker.project_id. */
function legacyRaw(over: RawFrontMatter = {}): RawFrontMatter {
  return {
    tracker: { kind: 'file', project_id: 'acme' },
    workspace: { root: '/ws', repo: '/repos/acme' },
    logs_root: '/logs',
    ...over,
  };
}

describe('migrateOpenState', () => {
  it('is a no-op on a fresh install with no active project', () => {
    const raw: RawFrontMatter = { tracker: { kind: 'file' } };
    const out = migrateOpenState(raw, { pathExists: never, resolvedGlobal: resolved(raw) });
    expect(out).toEqual({ changed: false, notes: [] });
    expect(raw).toEqual({ tracker: { kind: 'file' } });
  });

  it('is a no-op once any registry entry is already open', () => {
    const raw = legacyRaw({
      projects: [{ name: 'Acme', project_id: 'acme', repo: '/repos/acme', open: true }],
    });
    const out = migrateOpenState(raw, { pathExists: never, resolvedGlobal: resolved(raw) });
    expect(out.changed).toBe(false);
  });

  it('opens the matching registry entry', () => {
    const raw = legacyRaw({
      projects: [
        { name: 'Other', project_id: 'other', repo: '/repos/other' },
        { name: 'Acme', project_id: 'acme', repo: '/repos/acme' },
      ],
    });
    const out = migrateOpenState(raw, { pathExists: never, resolvedGlobal: resolved(raw) });
    expect(out.changed).toBe(true);
    expect(out.notes.some((n) => n.includes('opened "acme"'))).toBe(true);
    const projects = raw['projects'] as Record<string, unknown>[];
    expect(projects[0]!['open']).toBeUndefined();
    expect(projects[1]!['open']).toBe(true);
    // The legacy pointer stays so an older binary still boots.
    expect((raw['tracker'] as Record<string, unknown>)['project_id']).toBe('acme');
  });

  it('synthesizes a registry entry when the active project is unregistered', () => {
    const raw = legacyRaw();
    const out = migrateOpenState(raw, { pathExists: never, resolvedGlobal: resolved(raw) });
    expect(out.changed).toBe(true);
    expect(raw['projects']).toEqual([
      { name: 'acme', project_id: 'acme', repo: '/repos/acme', open: true },
    ]);
    expect(out.notes.some((n) => n.includes('synthesized'))).toBe(true);
  });

  it('notes a missing repo instead of failing', () => {
    const raw: RawFrontMatter = { tracker: { kind: 'file', project_id: 'acme' } };
    const out = migrateOpenState(raw, { pathExists: never, resolvedGlobal: resolved(raw) });
    expect(out.changed).toBe(true);
    expect((raw['projects'] as Record<string, unknown>[])[0]!['repo']).toBe('');
    expect(out.notes.some((n) => n.includes('no workspace.repo'))).toBe(true);
  });

  it('pins the legacy layout when a shared clone / log tree already exists', () => {
    const raw = legacyRaw();
    const out = migrateOpenState(raw, {
      pathExists: (p) => p === '/ws/.repo/.git' || p === '/logs',
      resolvedGlobal: resolved(raw),
    });
    const entry = (raw['projects'] as Record<string, unknown>[])[0]!;
    expect(entry['workspace_root']).toBe('/ws');
    expect(entry['logs_root']).toBe('/logs');
    expect(out.notes.filter((n) => n.includes('pinned'))).toHaveLength(2);
  });

  it('pins only what exists on disk', () => {
    const raw = legacyRaw();
    migrateOpenState(raw, { pathExists: (p) => p === '/logs', resolvedGlobal: resolved(raw) });
    const entry = (raw['projects'] as Record<string, unknown>[])[0]!;
    expect(entry['workspace_root']).toBeUndefined();
    expect(entry['logs_root']).toBe('/logs');
  });

  it('is idempotent — a second run changes nothing', () => {
    const raw = legacyRaw();
    const opts = { pathExists: (p: string) => p === '/logs', resolvedGlobal: resolved(raw) };
    migrateOpenState(raw, opts);
    const after = structuredClone(raw);
    const second = migrateOpenState(raw, opts);
    expect(second).toEqual({ changed: false, notes: [] });
    expect(raw).toEqual(after);
  });
});
