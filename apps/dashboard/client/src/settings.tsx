import { useEffect, useState } from 'preact/hooks';
import { hostApi, type SettingsDTO } from './api.js';

const BACKENDS = ['claude-sdk', 'claude-cli', 'codex-cli', 'opencode-cli'];
const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan'];

/**
 * Settings screen (modal overlay): edit HOST-WIDE runtime preferences, persisted to the global
 * WORKFLOW.md. A save resizes the shared pools and recomposes every open project's config, which the
 * server announces with a `settings_changed` event — the app refetches off that, not from here.
 */
export function SettingsModal(props: { onClose: () => void }) {
  const [form, setForm] = useState<SettingsDTO | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    hostApi
      .settings()
      .then(setForm)
      .catch((e) => setErr((e as Error).message));
  }, []);

  const setAgent = <K extends keyof SettingsDTO['agent']>(k: K, v: SettingsDTO['agent'][K]) => {
    setForm((f) => (f ? { ...f, agent: { ...f.agent, [k]: v } } : f));
    setSaved(false);
  };

  const setWorkspace = <K extends keyof SettingsDTO['workspace']>(
    k: K,
    v: SettingsDTO['workspace'][K],
  ) => {
    setForm((f) => (f ? { ...f, workspace: { ...f.workspace, [k]: v } } : f));
    setSaved(false);
  };

  const save = async () => {
    if (!form) return;
    setBusy(true);
    setErr(null);
    try {
      await hostApi.updateSettings({
        agent: {
          backend: form.agent.backend,
          model: form.agent.model?.trim() ? form.agent.model.trim() : null,
          permission_mode: form.agent.permission_mode,
          max_turns: form.agent.max_turns,
          max_continuations: form.agent.max_continuations,
          max_concurrent_agents: form.agent.max_concurrent_agents,
          max_concurrent_plans: form.agent.max_concurrent_plans,
          max_retry_backoff_ms: form.agent.max_retry_backoff_ms,
          turn_timeout_ms: form.agent.turn_timeout_ms,
          stall_timeout_ms: form.agent.stall_timeout_ms,
          tmux: form.agent.tmux,
          max_budget_usd: form.agent.max_budget_usd,
          config_dir: form.agent.config_dir?.trim() ? form.agent.config_dir.trim() : null,
        },
        polling: { interval_ms: form.polling.interval_ms },
        workspace: {
          branch_prefix: form.workspace.branch_prefix,
          mode: form.workspace.mode,
          merge_on_accept: form.workspace.merge_on_accept,
        },
        plan: { qa_mode: form.plan.qa_mode },
      });
      setSaved(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** `unit` is how many stored units one shown unit is: times are stored in ms, shown in s or min. */
  const numField = (
    label: string,
    value: number,
    onChange: (n: number) => void,
    test: string,
    hint?: string,
    unit = 1,
  ) => (
    <label class="field">
      <span>{label}</span>
      <input
        type="number"
        min="0"
        step="any"
        data-test={test}
        value={String(Math.round((value / unit) * 100) / 100)}
        onChange={(e) => {
          const raw = (e.target as HTMLInputElement).value;
          const n = Math.round(Number(raw) * unit);
          if (raw.trim() && Number.isFinite(n)) onChange(n);
        }}
      />
      {hint && <small>{hint}</small>}
    </label>
  );

  return (
    <div class="overlay" onClick={props.onClose}>
      <div
        class="modal settings"
        role="dialog"
        aria-label="Settings"
        data-test="settings-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <h3>Settings for all projects</h3>
        {err && (
          <div class="err-banner" style="border-radius:7px;margin-bottom:8px">
            {err}
          </div>
        )}
        {!form && !err && <div class="empty">loading…</div>}
        {form && (
          <div class="settings-body">
            <div class="settings-group">
              <div class="settings-h">Agent</div>
              <label class="field">
                <span>Backend</span>
                <select
                  data-test="set-backend"
                  value={form.agent.backend}
                  onChange={(e) => setAgent('backend', (e.target as HTMLSelectElement).value)}
                >
                  {BACKENDS.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </label>
              <label class="field">
                <span>Model</span>
                <input
                  data-test="set-model"
                  placeholder="Claude Code default, or opus, sonnet, haiku"
                  value={form.agent.model ?? ''}
                  onInput={(e) => setAgent('model', (e.target as HTMLInputElement).value)}
                />
              </label>
              <label class="field">
                <span>Claude account folder</span>
                <input
                  data-test="set-config-dir"
                  placeholder="~/.claude (default)"
                  value={form.agent.config_dir ?? ''}
                  onInput={(e) => setAgent('config_dir', (e.target as HTMLInputElement).value)}
                />
              </label>
              <p class="hint">
                Which Claude login agents use, such as ~/.claude-personal. A project can have its
                own, set in the project switcher.
              </p>
              <label class="field">
                <span>Permission mode</span>
                <select
                  data-test="set-permission"
                  value={form.agent.permission_mode}
                  onChange={(e) =>
                    setAgent('permission_mode', (e.target as HTMLSelectElement).value)
                  }
                >
                  {PERMISSION_MODES.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
              <div class="settings-row">
                {numField(
                  'Agents at once',
                  form.agent.max_concurrent_agents,
                  (n) => setAgent('max_concurrent_agents', n),
                  'set-max-concurrent',
                  'Implementers, over all projects',
                )}
                {numField(
                  'Reviewers and planners at once',
                  form.agent.max_concurrent_plans,
                  (n) => setAgent('max_concurrent_plans', n),
                  'set-max-concurrent-plans',
                  'Over all projects',
                )}
                {numField(
                  'Prompts per run',
                  form.agent.max_turns,
                  (n) => setAgent('max_turns', n),
                  'set-max-turns',
                  'The first is the task, others ask to finish',
                )}
                {numField(
                  'Runs without progress',
                  form.agent.max_continuations,
                  (n) => setAgent('max_continuations', n),
                  'set-max-continuations',
                  'Then the ticket waits for you. 0: no limit',
                )}
                {numField(
                  'Longest prompt, minutes',
                  form.agent.turn_timeout_ms,
                  (n) => setAgent('turn_timeout_ms', n),
                  'set-turn-timeout',
                  undefined,
                  60_000,
                )}
                {numField(
                  'Restart when silent for, minutes',
                  form.agent.stall_timeout_ms,
                  (n) => setAgent('stall_timeout_ms', n),
                  'set-stall-timeout',
                  undefined,
                  60_000,
                )}
                {numField(
                  'Longest wait between retries, seconds',
                  form.agent.max_retry_backoff_ms,
                  (n) => setAgent('max_retry_backoff_ms', n),
                  'set-retry-backoff',
                  undefined,
                  1000,
                )}
                {numField(
                  'Look for work every, seconds',
                  form.polling.interval_ms,
                  (n) => setForm((f) => (f ? { ...f, polling: { interval_ms: n } } : f)),
                  'set-poll-interval',
                  undefined,
                  1000,
                )}
              </div>
              <label class="field check">
                <input
                  type="checkbox"
                  data-test="set-tmux"
                  checked={form.agent.tmux}
                  onChange={(e) => setAgent('tmux', (e.target as HTMLInputElement).checked)}
                />
                <span>Supervise CLI agents under tmux</span>
              </label>
            </div>

            <div class="settings-group">
              <div class="settings-h">Workspace</div>
              <label class="field">
                <span>Workspace mode</span>
                <select
                  data-test="set-workspace-mode"
                  value={form.workspace.mode}
                  onChange={(e) => setWorkspace('mode', (e.target as HTMLSelectElement).value)}
                >
                  <option value="single_dir">In the project folder, one ticket at a time</option>
                  <option value="worktree">
                    A separate git worktree per ticket, several at a time
                  </option>
                </select>
              </label>
              <span class="muted" style="font-size:11px">
                Applies at once if no agent is running, else at the next restart.
              </span>
              {form.workspace.mode === 'worktree' && (
                <>
                  <label class="field">
                    <span>Branch prefix</span>
                    <input
                      data-test="set-branch-prefix"
                      value={form.workspace.branch_prefix}
                      onInput={(e) =>
                        setWorkspace('branch_prefix', (e.target as HTMLInputElement).value)
                      }
                    />
                  </label>
                  <label class="field check">
                    <input
                      type="checkbox"
                      data-test="set-merge-on-accept"
                      checked={form.workspace.merge_on_accept}
                      onChange={(e) =>
                        setWorkspace('merge_on_accept', (e.target as HTMLInputElement).checked)
                      }
                    />
                    <span>Merge the ticket's branch when it is accepted</span>
                  </label>
                </>
              )}
            </div>

            <div class="settings-group">
              <div class="settings-h">Plan mode</div>
              <label class="field">
                <span>When the planner asks you something</span>
                <select
                  data-test="set-plan-qa-mode"
                  value={form.plan.qa_mode}
                  onChange={(e) =>
                    setForm((f) =>
                      f ? { ...f, plan: { qa_mode: (e.target as HTMLSelectElement).value } } : f,
                    )
                  }
                >
                  <option value="live">The agent waits and continues at once</option>
                  <option value="pause">The agent stops and resumes when you answer</option>
                </select>
              </label>
            </div>
          </div>
        )}
        <div class="modal-actions">
          <span class="muted" style="margin-right:auto;font-size:11.5px">
            {saved ? 'Saved ✓' : ''}
          </span>
          <button class="btn ghost sm" onClick={props.onClose}>
            Close
          </button>
          <button
            class="btn primary sm"
            data-test="settings-save"
            disabled={busy || !form}
            onClick={save}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}
