import { defineConfig } from 'vitest/config';

/**
 * One vitest run covers both halves of this package:
 *   - `src/**` — the fastify server (node environment, the default);
 *   - `client/src/**` — the Preact SPA, which opts into happy-dom per file via
 *     `// @vitest-environment happy-dom`.
 *
 * The `oxc` block is what lets `.tsx` compile with Preact's JSX runtime (vite's preact preset only
 * applies to `vite build`, not to vitest's transform).
 */
export default defineConfig({
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  test: {
    include: ['src/**/*.test.ts', 'client/src/**/*.test.{ts,tsx}'],
  },
});
