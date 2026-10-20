import { createProject, createTask, expect, login, test } from './fixtures';

test('dragging a card to another column changes its status', async ({ page, server }) => {
  const project = await createProject(server, 'Kanban Project');
  const task = await createTask(server, project.id, 'Draggable card');
  await login(page, server, `/projects/${project.id}`);

  const card = page.locator(`[data-task-id="${task.id}"]`);
  const target = page.locator('[data-column="in_progress"]');
  await expect(page.locator('[data-column="todo"]').locator(`[data-task-id="${task.id}"]`)).toBeVisible();

  await card.hover();
  const from = (await card.getByRole('button', { name: 'Reorder' }).boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 10, { steps: 5 });
  await page.mouse.move(to.x + to.width / 2, to.y + Math.min(to.height / 2, 120), { steps: 20 });
  await page.mouse.up();

  await expect
    .poll(async () => (await server.api<{ status: string }>(`/api/tasks/${task.id}`)).status)
    .toBe('in_progress');
  await expect(target.locator(`[data-task-id="${task.id}"]`)).toBeVisible();
});
