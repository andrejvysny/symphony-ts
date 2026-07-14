import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, type DevServerStatus } from './api.js';
import { PulseDot } from './util.js';

/**
 * Top-bar controls for the active project's local dev-server: a status dot, a Start/Stop button, and
 * (when running with a configured URL) an "Open" link. Self-polls status every 3s and refetches
 * immediately after a start/stop. Renders nothing until the active project has a dev-server configured.
 */
export function DevServerControls() {
  const [status, setStatus] = useState<DevServerStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () =>
      api
        .devServerStatus()
        .then(setStatus)
        .catch(() => undefined),
    [],
  );

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [load]);

  if (!status?.configured) return null;

  const running = status.running;
  const toggle = async (): Promise<void> => {
    setBusy(true);
    try {
      if (running) await api.stopDevServer();
      else await api.startDevServer();
      await load();
    } finally {
      setBusy(false);
    }
  };

  const title = running
    ? `Running${status.pid ? ` (pid ${status.pid})` : ''}: ${status.command ?? ''}`
    : status.lastError
      ? `Last run failed: ${status.lastError}`
      : `Start: ${status.command ?? 'dev server'}`;

  return (
    <div class="devserver" data-test="dev-server" title={title}>
      {running ? <PulseDot /> : <span class="ds-dot" />}
      <button
        class="btn sm"
        data-test="dev-server-toggle"
        disabled={busy}
        onClick={() => void toggle()}
      >
        {busy ? '…' : running ? 'Stop' : 'Start'}
      </button>
      {running && status.url ? (
        <a
          class="btn sm"
          data-test="dev-server-open"
          href={status.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open ↗
        </a>
      ) : null}
    </div>
  );
}
