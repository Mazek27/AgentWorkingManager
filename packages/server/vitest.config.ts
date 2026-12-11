import { defineConfig } from 'vitest/config';

// Most tests use real SQLite (a freshly migrated DB per test), the fs and local HTTP servers. Unloaded each
// takes milliseconds, but on a busy machine (another suite or build, a slow Windows fs) the heaviest take a few
// seconds, too close to the 5 s default. The root `pnpm test` runs the package suites one after another so
// they do not compete for the CPU; this margin covers the remaining load.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // One retry, on purpose: many server tests use fake timers / setSystemTime (sweepers, scheduler, leader, digest,
    // time-travel) or wait on real timers (webhooks, ws, mcp, worker), so a loaded machine can miss a timing window
    // without any bug. Deterministic suites (project-export, notifications, due-notifications) passed 40 repeated runs
    // under load (AWM-487), so this does not hide a known flake. A deterministic regression fails both attempts and
    // still fails the run.
    retry: 1,
    // A server started by a test runs the embeddings worker (leader loop). Point it at a closed loopback port so its
    // probe fails at once (connection refused, then backoff) instead of resolving / waiting on http://llm:11434 or a
    // model the developer happens to run; tests of the worker and service inject fake clients.
    env: { AWM_EMBED: 'on', AWM_EMBED_URL: 'http://127.0.0.1:9', AWM_EMBED_TIMEOUT_MS: '1000' },
  },
});
