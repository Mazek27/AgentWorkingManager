import { defineConfig } from 'vitest/config';

// The tests spawn real node processes (hooks, awm-doc). Under load (pnpm -r runs the server and web
// suites in parallel) a single spawn can take seconds, so the 5 s default flakes without any bug.
export default defineConfig({
  test: { testTimeout: 30_000, hookTimeout: 30_000 },
});
