import { test as base, expect, type Page } from '@playwright/test';
import { startServer, type TestServer } from './server';

export * from './server';
export { expect };

/** Goes through the real login form (TokenForm: label "Token", button "Unlock") and waits for the shell. */
export async function login(page: Page, server: Pick<TestServer, 'baseURL' | 'token'>, path = '/'): Promise<void> {
  await page.goto(`${server.baseURL}${path}`);
  await page.getByLabel('Token').fill(server.token);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByLabel('Token')).toHaveCount(0);
}

/** `server`: one fresh server (temp home, random port, token) per worker, i.e. shared by all spec files; seed unique data per test. */
export const test = base.extend<object, { server: TestServer }>({
  server: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructuring pattern for the fixtures argument
    async ({}, use) => {
      const server = await startServer();
      await use(server);
      await server.dispose();
    },
    { scope: 'worker' },
  ],
});
