import { afterEach, describe, expect, it } from 'vitest';
import { Previews } from './previews.js';

const SERVE = `exec node -e "require('http').createServer((q,r)=>r.end(process.env.PORT)).listen($PORT)"`;
const cfg = (over: object = {}) => ({
  start: SERVE,
  url: 'http://localhost:$PORT',
  ready_timeout_ms: 10_000,
  ttl_ms: 60_000,
  ...over,
});
const ctx = { cwd: process.cwd(), env: {} };

describe('Previews', () => {
  const previews = new Previews();
  afterEach(() => previews.stopAll());

  it('gives each ticket its own running copy and stops it', async () => {
    const [a, b] = await Promise.all([
      previews.start('a', cfg(), ctx),
      previews.start('b', cfg(), ctx),
    ]);
    if (!a.ok || !b.ok) throw new Error('not started');
    expect(a.url).not.toBe(b.url);
    expect(a.url).toContain(await (await fetch(a.url)).text());
    expect(await previews.start('a', cfg(), ctx)).toEqual(a); // reused, not started twice

    expect(await previews.stop('a')).toBe(true);
    expect(previews.url('a')).toBeNull();
    await expect(fetch(a.url)).rejects.toThrow();
    expect(previews.url('b')).toBe(b.url);
  });

  it('reports a command that exits, and one that never answers', async () => {
    const exits = await previews.start('a', cfg({ start: 'echo no such script >&2; exit 3' }), ctx);
    expect(exits).toMatchObject({ ok: false });
    expect(!exits.ok && exits.error).toContain('exited (3)');
    const silent = await previews.start(
      'b',
      cfg({ start: 'sleep 30', ready_timeout_ms: 600 }),
      ctx,
    );
    expect(!silent.ok && silent.error).toContain('did not answer');
    expect(previews.url('b')).toBeNull();
  });
});
