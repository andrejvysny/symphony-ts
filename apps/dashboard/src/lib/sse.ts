/**
 * The one server-sent-events helper: hijack the reply, write the SSE preamble, keep the stream warm
 * with a 20s heartbeat, and tear the subscription down exactly once when the client goes away.
 *
 * Every SSE endpoint (per-issue logs, per-order logs, the global event stream) goes through this —
 * previously the same block was copy-pasted three times.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

/** Heartbeat so idle proxies don't drop a long, quiet stream. */
const PING_INTERVAL_MS = 20_000;

export interface SseHandle {
  /** An unnamed message: `data: <json>`. */
  data(payload: unknown): void;
  /** A named message: `event: <name>` + `data: <json>`. */
  event(name: string, payload: unknown): void;
}

/**
 * Open an SSE stream. `setup` runs after the preamble is written and returns the teardown for
 * whatever it subscribed to (or nothing). Never throws into fastify — the reply is already hijacked.
 */
export function sseStream(
  req: FastifyRequest,
  reply: FastifyReply,
  setup: (sse: SseHandle) => (() => void) | void,
): void {
  reply.hijack();
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  const write = (chunk: string): void => {
    if (!reply.raw.writableEnded) reply.raw.write(chunk);
  };
  const sse: SseHandle = {
    data: (payload) => write(`data: ${JSON.stringify(payload)}\n\n`),
    event: (name, payload) => write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`),
  };

  // `event: open` first — the client treats it as "stream established" (kept for compatibility).
  write('event: open\ndata: {}\n\n');

  let teardown: (() => void) | void;
  try {
    teardown = setup(sse);
  } catch {
    // A failed subscribe must still leave a well-formed (empty) stream rather than a dangling socket.
    reply.raw.end();
    return;
  }

  const ping = setInterval(() => write(': ping\n\n'), PING_INTERVAL_MS);
  ping.unref?.();
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(ping);
    teardown?.();
  };
  req.raw.on('close', cleanup);
}
