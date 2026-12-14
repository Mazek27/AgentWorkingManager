import { defineConfig } from 'vitest/config';

// Black-box parity suite: speaks HTTP / MCP / WebSocket to a spawned server (AWM_PARITY_TARGET, set by
// scripts/parity.mjs). No retry: a scenario that passes only on its retry is a real difference. One file at a time, each
// file spawns its own server.
export default defineConfig({
  test: {
    include: ['*.parity.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
    retry: 0,
    fileParallelism: false,
    reporters: ['default', './reporter.ts'],
  },
});
