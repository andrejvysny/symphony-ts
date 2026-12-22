/** The pipeline's rules and commands for this project. Switches apply at once, texts on save. */

import { useState } from 'preact/hooks';
import type { PipelineOverview, PipelinePatch } from './api.js';
import { Switch } from './switch.js';

interface Form {
  check_command: string;
  max_rework_rounds: string;
  max_ticket_cost_usd: string;
  preview_start: string;
  preview_url: string;
  deploy_command: string;
  smoke_command: string;
  rollback_command: string;
}

export const toForm = (s: PipelineOverview['settings']): Form => ({
  check_command: s.check_command ?? '',
  max_rework_rounds: String(s.max_rework_rounds),
  max_ticket_cost_usd: s.max_ticket_cost_usd === null ? '' : String(s.max_ticket_cost_usd),
  preview_start: s.preview?.start ?? '',
  preview_url: s.preview?.url ?? '',
  deploy_command: s.deploy_command ?? '',
  smoke_command: s.smoke_command ?? '',
  rollback_command: s.rollback_command ?? '',
});

/** Only what changed, so that settings inherited from the global file stay inherited. */
export function settingsPatch(before: Form, now: Form): PipelinePatch {
  const patch: PipelinePatch = {};
  for (const k of ['check_command', 'deploy_command', 'smoke_command', 'rollback_command'] as const)
    if (now[k].trim() !== before[k]) patch[k] = now[k].trim() || null;
  if (now.max_rework_rounds !== before.max_rework_rounds)
    patch.max_rework_rounds = Number(now.max_rework_rounds);
  if (now.max_ticket_cost_usd !== before.max_ticket_cost_usd)
    patch.max_ticket_cost_usd = now.max_ticket_cost_usd ? Number(now.max_ticket_cost_usd) : null;
  if (now.preview_start !== before.preview_start || now.preview_url !== before.preview_url)
    patch.preview = now.preview_start.trim()
      ? {
          start: now.preview_start.trim(),
          ...(now.preview_url.trim() ? { url: now.preview_url.trim() } : {}),
        }
      : null;
  return patch;
}

export function PipelineSettings(props: {
  overview: PipelineOverview;
  onSave: (patch: PipelinePatch) => Promise<boolean>;
}) {
  const s = props.overview.settings;
  const saved = toForm(s);
  const [form, setForm] = useState<Form>(saved);
  const [busy, setBusy] = useState(false);
  const patch = settingsPatch(saved, form);
  const dirty = Object.keys(patch).length > 0;

  const input = (
    k: keyof Form,
    label: string,
    placeholder: string,
    over: { type?: string; hint?: string; mono?: boolean } = {},
  ) => (
    <label class="field">
      <span>{label}</span>
      <input
        class={over.mono === false ? '' : 'mono'}
        type={over.type ?? 'text'}
        min={0}
        step="any"
        data-test={`set-${k}`}
        placeholder={placeholder}
        value={form[k]}
        onInput={(e) => setForm({ ...form, [k]: (e.target as HTMLInputElement).value })}
      />
      {over.hint && <small>{over.hint}</small>}
    </label>
  );
  const toggle = (
    k: 'board_tickets' | 'auto_accept' | 'post_merge_check',
    label: string,
    hint: string,
    disabled = false,
  ) => (
    <div class="setting">
      <span>
        {label}
        <small>{hint}</small>
      </span>
      <Switch
        on={s[k]}
        label={label}
        disabled={disabled}
        test={`set-${k}`}
        onChange={(v) => void props.onSave({ [k]: v })}
      />
    </div>
  );

  return (
    <form
      class="pipe-settings"
      data-test="pipeline-settings"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        void props.onSave(patch).finally(() => setBusy(false));
      }}
    >
      <h2>Pipeline for this project</h2>
      {toggle('board_tickets', 'Check board tickets', 'Off: only factory runs are checked.')}
      {toggle('auto_accept', 'Merge automatically', 'Off: a ticket that passes waits for you.')}
      {input('check_command', 'Check command', 'pnpm build && pnpm test', {
        hint: 'Must succeed before reviewers start. Symphony runs it, not an agent.',
      })}
      <div class="two">
        {input('max_rework_rounds', 'Attempts to fix', '3', { type: 'number', mono: false })}
        {input('max_ticket_cost_usd', 'Budget per ticket, $', 'none', {
          type: 'number',
          mono: false,
        })}
      </div>
      <h3>Preview</h3>
      {input('preview_start', 'Start command', 'pnpm dev --port $PORT', {
        hint: 'Used by QA, and by you from a ticket. $PORT is a free port.',
      })}
      {form.preview_start && input('preview_url', 'Address', 'http://localhost:$PORT')}
      <h3>After the merge</h3>
      {toggle(
        'post_merge_check',
        'Run the check command again',
        s.check_command ? 'On the merged result.' : 'Needs a check command.',
        !s.check_command && !s.post_merge_check,
      )}
      {input('deploy_command', 'Deploy command', 'Nothing is deployed', {
        hint: 'Runs on your machine with your credentials after every merge.',
      })}
      {form.deploy_command && (
        <>
          {input('smoke_command', 'Smoke test command', 'curl -f https://example.com/health')}
          {input('rollback_command', 'Rollback command', 'Runs when the smoke test fails')}
        </>
      )}
      <div class="form-foot">
        <span class="hint">{dirty ? 'Not saved yet' : ''}</span>
        <span class="fill" />
        {dirty && (
          <button type="button" class="btn ghost sm" onClick={() => setForm(saved)}>
            Undo
          </button>
        )}
        <button class="btn sm primary" data-test="save-pipeline" disabled={busy || !dirty}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );
}
