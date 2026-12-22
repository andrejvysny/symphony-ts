import { createServer } from 'node:net';
import {
  defaultDevServerSpawner,
  DevServerManager,
  type DevServerSpawner,
} from '../dev-server/manager.js';
import type { PipelineConfig } from '../config/schema.js';

type PreviewConfig = NonNullable<PipelineConfig['preview']>;

export type PreviewResult = { ok: true; url: string } | { ok: false; error: string };

interface Preview {
  server: DevServerManager;
  url: string;
  ready: Promise<PreviewResult>;
  expiry: NodeJS.Timeout;
}

const PROBE_INTERVAL_MS = 250;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      s.close(() =>
        typeof address === 'object' && address
          ? resolve(address.port)
          : reject(new Error('no free port')),
      );
    });
  });
}

/** Any answer counts: an application may well reply 404 or 500 on `/` and still be up. */
async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2_000), redirect: 'manual' });
    return true;
  } catch {
    return false;
  }
}

/** Running copies of the application, one per ticket, each on its own port. */
export class Previews {
  private readonly running = new Map<string, Preview>();

  constructor(private readonly spawner: DevServerSpawner = defaultDevServerSpawner) {}

  /** Address of the ticket's preview, if one is up. */
  url(issueId: string): string | null {
    const p = this.running.get(issueId);
    return p?.server.isRunning() ? p.url : null;
  }

  /** Start the application from `cwd` and wait until it answers. Reuses one that is running. */
  async start(
    issueId: string,
    cfg: PreviewConfig,
    ctx: { cwd: string; env: Record<string, string> },
  ): Promise<PreviewResult> {
    const existing = this.running.get(issueId);
    if (existing?.server.isRunning()) return existing.ready;
    if (existing) await this.stop(issueId);
    const port = String(await freePort());
    const url = cfg.url.replaceAll('$PORT', port);
    const server = new DevServerManager(this.spawner);
    server.start(
      { start: cfg.start.replaceAll('$PORT', port) },
      { cwd: ctx.cwd, env: { ...ctx.env, PORT: port } },
    );
    const expiry = setTimeout(() => void this.stop(issueId), cfg.ttl_ms);
    expiry.unref();
    const ready = this.waitUntilReady(server, url, cfg.ready_timeout_ms);
    this.running.set(issueId, { server, url, ready, expiry });
    const result = await ready;
    if (!result.ok) await this.stop(issueId);
    return result;
  }

  async stop(issueId: string): Promise<boolean> {
    const p = this.running.get(issueId);
    if (!p) return false;
    this.running.delete(issueId);
    clearTimeout(p.expiry);
    await p.server.stop();
    return true;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.running.keys()].map((id) => this.stop(id)));
  }

  private async waitUntilReady(
    server: DevServerManager,
    url: string,
    timeoutMs: number,
  ): Promise<PreviewResult> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!server.isRunning()) {
        const { lastError, lastExitCode } = server.status(true);
        return {
          ok: false,
          error: `the preview command exited (${lastExitCode ?? 'killed'})${lastError ? `:\n${lastError}` : ''}`,
        };
      }
      if (await answers(url)) return { ok: true, url };
      await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS));
    }
    return { ok: false, error: `${url} did not answer within ${Math.round(timeoutMs / 1000)} s` };
  }
}
