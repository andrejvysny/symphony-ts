import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENT_SYSTEM_PROMPT,
  DEFAULT_PROMPT_STATE_NAMES,
  buildAgentSystemPrompt,
} from './system-prompt.js';

const LIGHT_MARKER = 'narrowest check';
const FULL_MARKER = 'read your complete diff';

describe('buildAgentSystemPrompt', () => {
  it('defaults to the full variant (back-compat with DEFAULT_AGENT_SYSTEM_PROMPT)', () => {
    const rendered = buildAgentSystemPrompt(DEFAULT_PROMPT_STATE_NAMES);
    expect(rendered).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
    expect(rendered).toContain(FULL_MARKER);
    expect(rendered).not.toContain(LIGHT_MARKER);
  });

  it('renders configured state names into the contract', () => {
    const rendered = buildAgentSystemPrompt({ review: 'QA', inProgress: 'Doing' });
    expect(rendered).toContain('"QA"');
    expect(rendered).toContain('"Doing"');
    expect(rendered).not.toContain('Human Review');
  });

  it('light variant scopes verification down and carries the escalation clause', () => {
    const light = buildAgentSystemPrompt(DEFAULT_PROMPT_STATE_NAMES, { verification: 'light' });
    expect(light).toContain(LIGHT_MARKER);
    expect(light).toContain('tracker_escalate');
    expect(light).toContain('Never scale verification down');
    expect(light).not.toContain(FULL_MARKER);
  });

  it('full variant mandates build+tests+lint, coverage-first diff review, and a claims audit — no escalation clause', () => {
    const full = buildAgentSystemPrompt(DEFAULT_PROMPT_STATE_NAMES, { verification: 'full' });
    expect(full).toContain('build, tests, and lint');
    expect(full).toContain(FULL_MARKER);
    expect(full).toContain('Audit every claim');
    expect(full).not.toContain('tracker_escalate');
  });

  it('the two variants differ only in the verification section', () => {
    const light = buildAgentSystemPrompt(DEFAULT_PROMPT_STATE_NAMES, { verification: 'light' });
    const full = buildAgentSystemPrompt(DEFAULT_PROMPT_STATE_NAMES, { verification: 'full' });
    const strip = (s: string) =>
      s.replace(/<verification_and_done>[\s\S]*?<\/verification_and_done>/, '');
    expect(strip(light)).toBe(strip(full));
  });

  it('keeps the shared operating sections in both variants', () => {
    for (const verification of ['light', 'full'] as const) {
      const rendered = buildAgentSystemPrompt(DEFAULT_PROMPT_STATE_NAMES, { verification });
      for (const tag of [
        '<role>',
        '<operating_loop>',
        '<narration>',
        '<workspace>',
        '<scope>',
        '<tracker_protocol>',
        '<verification_and_done>',
        '<commits>',
        '<persistence>',
        '<blocked>',
        '<safety>',
      ])
        expect(rendered).toContain(tag);
      // No aggressive-language over-triggering (current models follow it literally).
      expect(rendered).not.toMatch(/CRITICAL|YOU MUST/);
    }
  });
});
