import { describe, expect, it } from 'vitest';
import { testConfig } from '../test-support.js';
import { sanitizeTmuxPart, tmuxSessionName } from './tmux-name.js';

describe('sanitizeTmuxPart', () => {
  it('maps tmux separators and other unsafe chars to _', () => {
    expect(sanitizeTmuxPart('a.b')).toBe('a_b');
    expect(sanitizeTmuxPart('a:b')).toBe('a_b');
    expect(sanitizeTmuxPart('a b')).toBe('a_b');
    expect(sanitizeTmuxPart('aéb')).toBe('a_b'); // unicode
  });

  it('leaves [A-Za-z0-9_-] untouched', () => {
    expect(sanitizeTmuxPart('ENG-1_ok')).toBe('ENG-1_ok');
  });
});

describe('tmuxSessionName', () => {
  it('uses symphony-<projectKey>-<identifier> when tracker.project_id is set', () => {
    const config = testConfig({ tracker: { kind: 'file', project_id: 'acme' } });
    expect(tmuxSessionName(config, 'ENG-1')).toBe('symphony-acme-ENG-1');
  });

  it('falls back to symphony-<identifier> without a project_id', () => {
    const config = testConfig();
    expect(tmuxSessionName(config, 'ENG-1')).toBe('symphony-ENG-1');
  });

  it('sanitizes a `.`-containing identifier in both modes', () => {
    const withProject = testConfig({ tracker: { kind: 'file', project_id: 'acme' } });
    expect(tmuxSessionName(withProject, 'ENG.1')).toBe('symphony-acme-ENG_1');

    const withoutProject = testConfig();
    expect(tmuxSessionName(withoutProject, 'ENG.1')).toBe('symphony-ENG_1');
  });

  it('sanitizes an unsafe project_id too', () => {
    const config = testConfig({ tracker: { kind: 'file', project_id: 'my project!' } });
    expect(tmuxSessionName(config, 'ENG-1')).toBe('symphony-my_project_-ENG-1');
  });
});
