/**
 * Claude subscription usage limits for the top-bar gauge, cached PER ACCOUNT.
 *
 * The single-project source cached one value for the whole process, which returned the wrong
 * account's figures as soon as two projects used different `CLAUDE_CONFIG_DIR`s. The cache key here
 * is the RESOLVED config dir (a project's `config_dir` → the global `agent.config_dir` → `default`),
 * so two projects on the same account share one fetch and two accounts never mask each other.
 */

import type { ClaudeUsageLimits } from '@symphony/agent-backends';
import { getClaudeUsageLimits, makeClaudeOAuthReader } from '@symphony/agent-backends';

/** Cache TTL for the undocumented usage-limit fetch — one poll per window, not per client request. */
export const USAGE_LIMITS_TTL_MS = 180_000;

/** The account key used when nothing configures a `CLAUDE_CONFIG_DIR` (i.e. `~/.claude`). */
export const DEFAULT_ACCOUNT_KEY = 'default';

/** Fetches the limits for ONE account dir (`undefined` = the default `~/.claude`). Test seam. */
export type UsageLimitsFetcher = (configDir: string | undefined) => Promise<ClaudeUsageLimits>;

export const defaultUsageLimitsFetcher: UsageLimitsFetcher = (configDir) =>
  getClaudeUsageLimits({ readToken: makeClaudeOAuthReader(configDir) });

export interface UsageLimitsCacheOptions {
  fetch?: UsageLimitsFetcher;
  ttlMs?: number;
  now?: () => number;
}

/**
 * Per-account TTL cache. The in-flight PROMISE is cached (not just the value) so N concurrent
 * dashboard clients on one account produce exactly one upstream request; a rejection evicts the
 * entry so the next caller retries instead of inheriting a poisoned cache.
 */
export class UsageLimitsCache {
  private readonly entries = new Map<string, { at: number; value: Promise<ClaudeUsageLimits> }>();
  private readonly fetch: UsageLimitsFetcher;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: UsageLimitsCacheOptions = {}) {
    this.fetch = opts.fetch ?? defaultUsageLimitsFetcher;
    this.ttlMs = opts.ttlMs ?? USAGE_LIMITS_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  get(configDir: string | undefined): Promise<ClaudeUsageLimits> {
    const key = configDir ?? DEFAULT_ACCOUNT_KEY;
    const at = this.now();
    const hit = this.entries.get(key);
    if (hit && at - hit.at < this.ttlMs) return hit.value;
    const value = this.fetch(configDir).catch((e: unknown) => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
      throw e;
    });
    this.entries.set(key, { at, value });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}
