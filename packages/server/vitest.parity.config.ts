import { defineConfig } from 'vitest/config';

// Black-box parity suite: speaks HTTP / MCP / WebSocket to a spawned server (AWM_PARITY_TARGET, default the built
// Node server). No retry: a scenario that passes only on its retry is a real difference. One file at a time, each
// file spawns its own server.
export default defineConfig({
  test: {
    include: ['parity/**/*.parity.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
    retry: 0,
    fileParallelism: false,
    reporters: ['default', './parity/reporter.ts'],
  },
});
