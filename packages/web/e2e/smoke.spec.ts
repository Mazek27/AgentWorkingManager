import { createProject, expect, login, test } from './fixtures';

test('board loads after login with the token', async ({ page, server }) => {
  const project = await createProject(server, 'Smoke Project');
  await login(page, server);
  await expect(page.getByText(project.name).first()).toBeVisible();
});
