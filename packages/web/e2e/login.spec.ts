import { expect, test } from './fixtures';

test.describe('login', () => {
  test('wrong token is rejected, right token unlocks and survives a reload', async ({ page, context, server }) => {
    await page.goto(server.baseURL);
    await expect(page.getByLabel('Token')).toBeVisible();

    await page.getByLabel('Token').fill('definitely-wrong');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByLabel('Token')).toBeVisible();
    expect((await context.cookies()).find((c) => c.name === 'awm_token')).toBeUndefined();

    await page.getByLabel('Token').fill(server.token);
    await page.getByRole('button', { name: 'Unlock' }).click();
    await expect(page.getByLabel('Token')).toHaveCount(0);
    await expect.poll(async () => (await context.cookies()).find((c) => c.name === 'awm_token')?.httpOnly).toBe(true);

    await page.reload();
    await expect(page.getByRole('button', { name: 'Search everything' }).first()).toBeVisible();
    await expect(page.getByLabel('Token')).toHaveCount(0);
  });
});
