import { createProject, createTask, expect, login, test } from './fixtures';

test('adding a note on the task page renders it and stores it', async ({ page, server }) => {
  const project = await createProject(server, 'Task Page Project');
  const task = await createTask(server, project.id, 'Task with a note');
  await login(page, server, `/projects/${project.id}/tasks/${task.id}`);

  const text = 'e2e note: hello from Playwright';
  await page.getByLabel('Add a note').fill(text);
  await page.getByRole('button', { name: 'Add note' }).click();

  await expect(page.getByText(text, { exact: true })).toBeVisible();
  await expect
    .poll(async () =>
      (await server.api<{ noteEntries: { body: string }[] }>(`/api/tasks/${task.id}`)).noteEntries.map((n) => n.body),
    )
    .toContain(text);
});
