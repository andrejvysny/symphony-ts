/**
 * Request-shape validation + tiny response helpers shared by every route module.
 * Lifted verbatim out of the old monolithic `server.ts` (no behaviour change).
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

/** Methods that are rejected with 405 on read-only routes. */
export const OTHER_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

export const REFRESH_MIN_INTERVAL_MS = 500;
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Large enough for a specification of `factory.max_spec_chars` in any script. */
export const MAX_JSON_BYTES = 8 * 1024 * 1024;

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
export const isEffort = (v: unknown): v is Effort =>
  typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);

const COMPLEXITIES = ['simple', 'standard', 'complex'] as const;
export type Complexity = (typeof COMPLEXITIES)[number];
export const isComplexity = (v: unknown): v is Complexity =>
  typeof v === 'string' && (COMPLEXITIES as readonly string[]).includes(v);

/** Allowed ticket types (kept in sync with the client's ISSUE_TYPES). '' clears the type. */
export const ISSUE_TYPES: readonly string[] = [
  'bug',
  'feature',
  'task',
  'enhancement',
  'chore',
  'docs',
];

export type DevServerPatch = { start: string; stop?: string; url?: string };

/**
 * Normalize an untrusted `dev_server` body field. `null` → clear (only meaningful on update);
 * an object with a string `start` → the config (the host validates the rest); anything else →
 * `undefined` (field absent/invalid, leave the project's dev_server untouched).
 */
export function parseDevServer(v: unknown): DevServerPatch | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o['start'] !== 'string') return undefined;
  return {
    start: o['start'],
    ...(typeof o['stop'] === 'string' ? { stop: o['stop'] } : {}),
    ...(typeof o['url'] === 'string' ? { url: o['url'] } : {}),
  };
}

export const UPLOAD_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json',
};

/** The one error envelope every route emits: `{ error: { code, message?, ...extra } }`. */
export function errorBody(
  code: string,
  message?: string,
  extra?: Record<string, unknown>,
): { error: Record<string, unknown> } {
  return {
    error: { code, ...(message !== undefined ? { message } : {}), ...(extra ?? {}) },
  };
}

export function methodNotAllowed(_req: FastifyRequest, reply: FastifyReply): FastifyReply {
  return reply.code(405).send(errorBody('method_not_allowed'));
}

/**
 * Run a handler body, mapping any throw onto `status` + `code` (the old per-route try/catch).
 * Returns whatever the body returns, or the sent reply on failure.
 */
export async function attempt<T>(
  reply: FastifyReply,
  status: number,
  code: string,
  fn: () => Promise<T> | T,
): Promise<unknown> {
  try {
    return await fn();
  } catch (e) {
    return reply.code(status).send(errorBody(code, (e as Error).message));
  }
}
