import { createProject, expect, login, test } from './fixtures';

test('board loads after login with the token, without CSP violations', async ({ page, server }) => {
  const violations: string[] = [];
  page.on('console', (m) => {
    if (/content security policy/i.test(m.text())) violations.push(m.text());
  });
  const project = await createProject(server, 'Smoke Project');
  await login(page, server);
  await expect(page.getByText(project.name).first()).toBeVisible();
  expect(violations).toEqual([]);
});
