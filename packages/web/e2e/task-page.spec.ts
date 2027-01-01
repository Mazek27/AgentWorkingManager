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

test('a worker task waits in the In review column and gets the review panel with the project gate off', async ({
  page,
  server,
}) => {
  const project = await createProject(server, 'Worker Review Project');
  const task = await createTask(server, project.id, 'Task run by a worker');
  const worker = await server.api<{ agentId: string }>('/api/workers/register', {
    body: { project: project.id, host: 'testhost', slot: 1, version: '1.0.0' },
  });
  const as = (method: string, path: string, body?: unknown) =>
    fetch(`${server.baseURL}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${server.token}`,
        'content-type': 'application/json',
        'x-awm-agent-id': worker.agentId,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).then((r) => r.status);
  expect(await as('POST', `/api/tasks/${task.id}/claim`)).toBe(200);
  expect(await as('PATCH', `/api/tasks/${task.id}`, { status: 'done' })).toBe(409);
  expect(await as('PATCH', `/api/tasks/${task.id}`, { status: 'in_review' })).toBe(200);

  await login(page, server, `/projects/${project.id}`);
  await expect(page.getByText('In review', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Task run by a worker')).toBeVisible();

  await page.goto(`${server.baseURL}/projects/${project.id}/tasks/${task.id}`);
  await expect(page.getByRole('heading', { name: 'Waiting for your review' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Send back/ }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect.poll(async () => (await server.api<{ status: string }>(`/api/tasks/${task.id}`)).status).toBe('done');
});
