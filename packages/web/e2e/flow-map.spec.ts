import { createProject, expect, login, type TestServer, test } from './fixtures';

interface Registered {
  agentId: string;
}

const register = (server: TestServer, project: string, name: string, parentAgentId?: string) =>
  server.api<Registered>('/api/agents/register', {
    body: { name, project, protocolVersion: 51, ...(parentAgentId ? { parentAgentId } : {}) },
  });

const frame = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'Agent flow map' });
const zoom = (page: import('@playwright/test').Page) => page.getByTestId('flow-zoom');
const percent = async (page: import('@playwright/test').Page) =>
  Number.parseInt((await zoom(page).textContent()) ?? '', 10);

test.describe('agent flow map', () => {
  test('draws a big orchestrator on the canvas, zooms, fits and opens an agent in the docked preview', async ({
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
    const canvas = map.locator('canvas');
    await expect(canvas).toBeVisible();
    await expect(map.getByRole('button', { name: /^Preview / })).toHaveCount(41);
    await expect(zoom(page)).toHaveText('100%');

    // The wheel zooms and the page does not scroll under the map.
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await canvas.hover();
    await page.mouse.wheel(0, 300);
    await expect.poll(() => percent(page)).toBeLessThan(100);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

    await map.getByRole('button', { name: 'Zoom in' }).click();
    const afterIn = await percent(page);
    await map.getByRole('button', { name: 'Fit' }).click();
    await expect.poll(() => percent(page)).toBeLessThan(afterIn);
    await expect(map.getByRole('group', { name: 'Zoom' })).toContainText('Overview');
    await map.getByRole('button', { name: '100%' }).click();
    await expect(zoom(page)).toHaveText('100%');

    // Opening from the agent list: the preview docks over the map, Escape closes it and the focus stays in the list.
    const control = map.getByRole('button', { name: 'Preview orchestrator' });
    await control.focus();
    await control.press('Enter');
    await expect(control).toHaveAttribute('aria-expanded', 'true');
    const panel = map.getByRole('complementary', { name: 'Agent preview' });
    await expect(panel).toBeVisible();
    await expect(page).toHaveURL(/open=/);
    await panel.getByRole('button', { name: 'Close the preview' }).focus();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(control).toBeFocused();
  });

  test('opens an agent by clicking its node, pans by dragging, and folds with the knob', async ({ page, server }) => {
    const project = await createProject(server, 'Click Project');
    const lead = await register(server, project.name, 'click-lead');
    await register(server, project.name, 'click-lead/sub-only', lead.agentId);
    await login(page, server, '/agents?view=tree');

    const map = frame(page);
    const canvas = map.locator('canvas');
    await expect(canvas).toBeVisible();
    await map.getByRole('button', { name: 'Fit' }).click();
    await expect.poll(() => percent(page)).toBeGreaterThan(0);

    // The map draws something other than its background.
    const painted = await canvas.evaluate((el: HTMLCanvasElement) => {
      const c = el.getContext('2d');
      if (!c) return 0;
      const { data } = c.getImageData(0, 0, el.width, el.height);
      const colours = new Set<number>();
      for (let i = 0; i < data.length; i += 400) colours.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
      return colours.size;
    });
    expect(painted).toBeGreaterThan(2);

    // At the landing view the top node of the subagent column is at a known spot. A drag moves the map, not a click.
    await map.getByRole('button', { name: '100%' }).click();
    await page.reload();
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('no canvas box');
    const spot = { x: box.x + 844, y: box.y + 108 };
    await page.mouse.move(spot.x, spot.y);
    await page.mouse.down();
    await page.mouse.move(spot.x - 100, spot.y - 20, { steps: 4 });
    await page.mouse.up();
    await expect(page).not.toHaveURL(/open=/);
    await page.mouse.click(spot.x - 100, spot.y - 20);
    await expect(page).toHaveURL(/open=/);
    await expect(map.getByRole('complementary', { name: 'Agent preview' })).toBeVisible();
    await map.getByRole('button', { name: 'Close the preview' }).click();
    await expect(page).not.toHaveURL(/open=/);

    // Pressing the list's fold control folds the branch: the subagent leaves the list.
    await expect(map.getByRole('button', { name: 'Preview sub-only' })).toHaveCount(1);
    await map.getByRole('button', { name: 'Fold the branch of click-lead' }).dispatchEvent('click');
    await expect(map.getByRole('button', { name: 'Preview sub-only' })).toHaveCount(0);
    await expect(page).toHaveURL(/folded=/);
    await map.getByRole('button', { name: 'Expand the branch of click-lead' }).dispatchEvent('click');
    await expect(map.getByRole('button', { name: 'Preview sub-only' })).toHaveCount(1);
  });

  test('shows a running tool call from its start until its end arrives', async ({ page, server }) => {
    const project = await createProject(server, 'Bubble Project');
    await server.api(`/api/projects/${project.id}`, { method: 'PATCH', body: { toolTrace: true } });
    const { agentId } = await register(server, project.name, 'bubble-agent');
    await login(page, server, '/agents?view=tree');
    const map = frame(page);
    await expect(map.locator('canvas')).toBeVisible();

    const at = new Date().toISOString();
    await server.api(`/api/agents/${agentId}/tool-calls/start`, {
      body: { toolUseId: 'u1', tool: 'Bash', summary: 'pnpm test', at },
    });
    const running = map.locator('[data-running-tool="Bash"]');
    await expect(running).toHaveCount(1);
    await expect(running).toContainText('pnpm test');

    await server.api(`/api/agents/${agentId}/tool-calls`, {
      body: { calls: [{ tool: 'Bash', summary: 'pnpm test', ms: null, status: 'ok', at, toolUseId: 'u1' }] },
    });
    await expect(running).toHaveCount(0);
  });

  // After the tests above: this server already has its big project, so this one sits further down the map.
  test('shows only projects with an agent, and comes back after a filter that empties the map', async ({
    page,
    server,
  }) => {
    const project = await createProject(server, 'Tree Project');
    await createProject(server, 'Idle Project');
    await register(server, project.name, 'lead');
    await login(page, server, '/agents?view=tree');

    const map = frame(page);
    await expect(map).toBeVisible();
    await expect(map.getByRole('link', { name: 'Tree Project' })).toHaveCount(1);
    await expect(map.getByRole('link', { name: 'Idle Project' })).toHaveCount(0);

    // No stale agents: the map gives way to the message and comes back as a new element.
    await page.getByRole('tab', { name: 'Stale' }).click();
    await expect(page.getByText('No agents right now.')).toBeVisible();
    await page.getByRole('tab', { name: /^All/ }).click();
    await expect(map.locator('canvas')).toBeVisible();
    await expect(zoom(page)).toHaveText('100%');
  });
});
