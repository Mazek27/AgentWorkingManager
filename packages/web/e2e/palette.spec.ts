import { createProject, createTask, expect, login, test } from './fixtures';

// The palette is search + task actions (no create action, no global shortcut): opened with the "Search everything" button.
test('palette finds a task, sets its status from the actions and opens it', async ({ page, server }) => {
  const project = await createProject(server, 'Palette Project');
  const task = await createTask(server, project.id, 'Zebrafish palette target');
  await login(page, server);

  await page.getByRole('button', { name: 'Search everything' }).first().click();
  const input = page.getByRole('combobox', { name: 'Search' });
  await expect(input).toBeFocused();
  await input.fill('Zebrafish palette');
  await expect(page.getByRole('option', { name: /Zebrafish palette target/ })).toBeVisible();

  await input.press('ArrowRight');
  await page.getByRole('option', { name: 'Status: In progress' }).click();
  await expect
    .poll(async () => (await server.api<{ status: string }>(`/api/tasks/${task.id}`)).status)
    .toBe('in_progress');

  await page.getByRole('option', { name: 'Open task' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/tasks/${task.id}`));
  await expect(page.getByRole('heading', { name: 'Zebrafish palette target' }).first()).toBeVisible();
});
