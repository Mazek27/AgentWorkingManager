import { defineConfig, devices } from '@playwright/test';

// Each spec file starts its own built AWM server (see e2e/server.ts). Run `pnpm e2e` at the repo root (builds first),
// or `pnpm --filter @awm/web e2e` when everything is already built.
export default defineConfig({
  testDir: 'e2e',
  outputDir: 'test-results',
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure', headless: true },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
