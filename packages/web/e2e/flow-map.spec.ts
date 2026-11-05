import { createProject, expect, login, type TestServer, test } from './fixtures';

interface Registered {
  agentId: string;
}

const register = (server: TestServer, project: string, name: string, parentAgentId?: string) =>
  server.api<Registered>('/api/agents/register', {
    body: { name, project, protocolVersion: 50, ...(parentAgentId ? { parentAgentId } : {}) },
  });

const frame = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'Agent flow map' });

test.describe('agent flow map', () => {
  test('a big orchestrator mounts only the nodes near the view and opens in place without leaving it', async ({
    page,
    server,
  }) => {
    const project = await createProject(server, 'Flow Project');
    const parent = await register(server, project.name, 'orchestrator');
    for (let i = 0; i < 40; i++)
      await register(server, project.name, `orchestrator/sub-${String(i).padStart(2, '0')}`, parent.agentId);
    await login(page, server, '/agents?view=tree');

    const map = frame(page);
    await expect(map).toBeVisible();
    await expect(map.getByRole('button', { name: 'Preview orchestrator' })).toBeVisible();
    // 40 subagents are 4 000+ px tall; far fewer nodes are in the DOM at the top.
    const mounted = await map.getByRole('button', { name: /^Preview / }).count();
    expect(mounted).toBeGreaterThan(3);
    expect(mounted).toBeLessThan(40);

    // Scroll down: the nodes of the window follow.
    await map.evaluate((el) => {
      el.scrollTop = 3800;
    });
    await expect(map.getByRole('button', { name: /^Preview sub-/ }).first()).toBeVisible();
    await expect(map.getByRole('button', { name: 'Preview orchestrator' })).toHaveCount(0);

    // Opening the orchestrator re-centres it on its children; its control stays inside the frame.
    await page.reload();
    const control = map.getByRole('button', { name: 'Preview orchestrator' });
    await control.click();
    await expect(control).toHaveAttribute('aria-expanded', 'true');
    await expect
      .poll(async () => {
        const box = await control.boundingBox();
        const view = await map.boundingBox();
        return box !== null && view !== null && box.y >= view.y - 1 && box.y + box.height <= view.y + view.height + 1;
      })
      .toBe(true);
  });

  // After the test above: this server already has its big project, so this one sits further down the map.
  test('shows only projects with an agent, and lands at the top again after a filter that empties the map', async ({
    page,
    server,
  }) => {
    const project = await createProject(server, 'Tree Project');
    await createProject(server, 'Idle Project');
    const lead = await register(server, project.name, 'lead');
    for (let i = 0; i < 30; i++)
      await register(server, project.name, `lead/sub-${String(i).padStart(2, '0')}`, lead.agentId);
    await login(page, server, '/agents?view=tree');

    const map = frame(page);
    await expect(map).toBeVisible();
    await map.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(map.getByRole('button', { name: 'Preview sub-29' })).toBeVisible();
    await expect(map.getByRole('link', { name: 'Idle Project' })).toHaveCount(0);

    // No stale agents: the map gives way to the message and comes back as a new element, scrolled to its top.
    await page.getByRole('tab', { name: 'Stale' }).click();
    await expect(page.getByText('No agents right now.')).toBeVisible();
    await page.getByRole('tab', { name: /^All/ }).click();
    await expect(map).toBeVisible();
    await expect
      .poll(async () => {
        const view = await map.boundingBox();
        const box = await map
          .getByRole('button', { name: /^Preview / })
          .first()
          .boundingBox();
        return view !== null && box !== null && box.y >= view.y && box.y + box.height <= view.y + view.height;
      })
      .toBe(true);
  });
});
