import { createProject, expect, login, test } from './fixtures';

interface ListedTask {
  id: string;
  title: string;
  description: string | null;
  status: string;
}

// The palette has no create action: a task is created from the project header's "New task" button (NewTaskForm dialog).
test('"New task" creates a task through the form; it is stored and shows on the board', async ({ page, server }) => {
  const project = await createProject(server, 'Create Task Project');
  await login(page, server, `/projects/${project.id}`);

  await page.getByRole('button', { name: 'New task', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New task' });
  await expect(dialog).toBeVisible();

  const title = 'Created through the UI form';
  await dialog.getByLabel('Title').fill(title);
  await dialog.getByLabel('Description').fill('e2e description');
  await dialog.getByLabel('Subtasks (one per line)').fill('First step\nSecond step');
  await dialog.getByRole('button', { name: 'Create task' }).click();
  await expect(dialog).toBeHidden();

  // Stored over REST: the project's task list has it, with the description and both subtasks.
  let created: ListedTask | undefined;
  await expect
    .poll(async () => {
      const tasks = await server.api<ListedTask[]>(`/api/projects/${project.id}/tasks`);
      created = tasks.find((t) => t.title === title);
      return created?.status;
    })
    .toBe('todo');
  expect(created!.description).toBe('e2e description');
  const detail = await server.api<{ subtasks: { title: string }[] }>(`/api/tasks/${created!.id}`);
  expect(detail.subtasks.map((s) => s.title)).toEqual(['First step', 'Second step']);

  // And its card is on the board, in the To do column.
  await expect(page.locator('[data-column="todo"]').locator(`[data-task-id="${created!.id}"]`)).toContainText(title);
});
