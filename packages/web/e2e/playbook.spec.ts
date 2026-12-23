import { createProject, expect, login, test } from './fixtures';

test('"New task" with a parameterised template asks for the required value and substitutes it', async ({
  page,
  server,
}) => {
  const project = await createProject(server, 'Playbook Project');
  await server.api(`/api/projects/${project.id}/templates`, {
    body: {
      name: 'release',
      subtasks: ['Tag {{version}}'],
      params: [{ name: 'version', required: true }],
    },
  });
  await login(page, server, `/projects/${project.id}`);

  await page.getByRole('button', { name: 'New task', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New task' });
  await dialog.getByLabel('Title').fill('Ship it');
  await dialog.getByRole('combobox', { name: 'Template' }).click();
  await page.getByRole('option', { name: /^release/ }).click();

  const playbook = dialog.getByRole('group', { name: 'Run playbook' });
  await expect(playbook).toBeVisible();
  const submit = dialog.getByRole('button', { name: 'Create task' });
  await expect(submit).toBeDisabled();
  await expect(dialog.getByTestId('required-params-hint')).toContainText('version');
  await playbook.getByLabel(/version/).fill('1.2.3');
  await submit.click();
  await expect(dialog).toBeHidden();

  const tasks = await server.api<{ id: string; title: string }[]>(`/api/projects/${project.id}/tasks`);
  const created = tasks.find((t) => t.title === 'Ship it');
  const detail = await server.api<{ subtasks: { title: string }[] }>(`/api/tasks/${created!.id}`);
  expect(detail.subtasks.map((s) => s.title)).toEqual(['Tag 1.2.3']);
});
